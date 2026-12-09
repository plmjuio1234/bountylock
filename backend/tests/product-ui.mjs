import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventEmitter, once } from "node:events";
import { promisify } from "node:util";
import pg from "pg";
import { chromium } from "playwright-core";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  hexToString,
  http,
  isAddress,
  formatUnits,
  parseUnits,
  parseEventLogs,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bountyLockAbi } from "../../apps/web/server/abi.mjs";

const { Client } = pg;
const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scenario = process.argv.slice(2).find((argument) => argument.startsWith("--scenario="))?.split("=")[1] ?? "core";
const startedAt = new Date().toISOString();
const runId = randomUUID();
const runDirectory = join(
  root,
  "test-results/product-ui",
  scenario,
  `${startedAt.replaceAll(":", "-")}-${runId.slice(0, 8)}`,
);
const actionLog = [];
const httpLog = [];
const walletLog = [];
const transactionHashes = [];
const screenshots = [];
const databaseAssertions = [];
const visualAssertions = [];
const lighthouseAudit = [];
const walletEvents = new EventEmitter();
const walletSignGates = new Map();
const walletTransactionGates = new Map();
const signerAccounts = [
  privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"),
  ...Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey())),
];
const walletClients = new Map();
const timeoutMs = 30_000;

let fixtureProcess;
let fixtureReady;
let cleanupRecord;
let cleanupRecordPromise;
let fixtureExitPromise;
let fixtureDiagnostics = "";
let browser;
let lighthouseBrowser;
let chromeDebugPort;
let database;
let currentPage;
let failure;
let cleanupError;

function bounded(promise, milliseconds, description) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${description} exceeded ${milliseconds} ms.`)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

function watch(promise) {
  return promise.then((value) => ({ value }), (error) => ({ error }));
}

function gateNextPersonalSign(address) {
  const key = address.toLowerCase();
  let markStarted;
  let release;
  const started = new Promise((resolvePromise) => { markStarted = resolvePromise; });
  const released = new Promise((resolvePromise) => { release = resolvePromise; });
  walletSignGates.set(key, { markStarted, released });
  return {
    started,
    release() {
      walletSignGates.delete(key);
      release();
    },
  };
}

function gateNextWalletTransaction(address) {
  const key = address.toLowerCase();
  let markStarted;
  let release;
  const started = new Promise((resolvePromise) => { markStarted = resolvePromise; });
  const released = new Promise((resolvePromise) => { release = resolvePromise; });
  const queue = walletTransactionGates.get(key) ?? [];
  queue.push({ markStarted, released });
  walletTransactionGates.set(key, queue);
  return {
    started,
    release,
  };
}

function gateRealApiResponse(page, urlPattern, shouldGate = () => true) {
  let resolveReached;
  let releaseResponse;
  let activeRouteHandled;
  let hasGated = false;
  const reached = new Promise((resolvePromise) => { resolveReached = resolvePromise; });
  const held = new Promise((resolvePromise) => { releaseResponse = resolvePromise; });
  const handler = async (route) => {
    if (hasGated || !shouldGate(route.request())) return route.continue();
    hasGated = true;
    let finishRoute;
    activeRouteHandled = new Promise((resolvePromise) => { finishRoute = resolvePromise; });
    try {
      const response = await route.fetch();
      resolveReached({ request: route.request(), response });
      await held;
      await route.fulfill({ response });
    } finally {
      finishRoute();
    }
  };
  const ready = page.route(urlPattern, handler);
  return {
    ready,
    reached,
    release: releaseResponse,
    async remove() {
      releaseResponse();
      if (activeRouteHandled) await activeRouteHandled;
      await page.unroute(urlPattern, handler);
    },
  };
}

function observeRequestFailure(page, predicate) {
  let resolveFailure;
  const promise = new Promise((resolvePromise) => { resolveFailure = resolvePromise; });
  const listener = (request) => {
    if (!predicate(request)) return;
    page.off("requestfailed", listener);
    resolveFailure(request);
  };
  page.on("requestfailed", listener);
  return { promise, dispose: () => page.off("requestfailed", listener) };
}

async function action(name, run) {
  const entry = { name, status: "started", startedAt: new Date().toISOString() };
  actionLog.push(entry);
  process.stdout.write(`[action] ${name} started\n`);
  try {
    const value = await run();
    entry.status = "passed";
    entry.completedAt = new Date().toISOString();
    process.stdout.write(`[action] ${name} passed\n`);
    return value;
  } catch (error) {
    entry.status = "failed";
    entry.completedAt = new Date().toISOString();
    entry.error = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[action] ${name} failed: ${entry.error}\n`);
    throw error;
  }
}

async function capture(page, name) {
  const path = join(runDirectory, name);
  process.stdout.write(`[capture] ${name} started\n`);
  await page.screenshot({ path, fullPage: true, animations: "disabled", timeout: timeoutMs });
  screenshots.push({ path: relative(root, path), viewport: page.viewportSize(), route: new URL(page.url()).pathname });
  process.stdout.write(`[capture] ${name} saved\n`);
}

async function startFixture() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be loaded from apps/web/.env.local.");
  let resolveReady;
  let rejectReady;
  let resolveCleanup;
  let resolveExit;
  let readySettled = false;
  const readyPromise = new Promise((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise;
    rejectReady = rejectPromise;
  });
  cleanupRecordPromise = new Promise((resolvePromise) => { resolveCleanup = resolvePromise; });
  fixtureExitPromise = new Promise((resolvePromise) => { resolveExit = resolvePromise; });

  fixtureProcess = spawn(process.execPath, [join(root, "backend/tests/workspace-fixture.mjs")], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = createInterface({ input: fixtureProcess.stdout });
  lines.on("line", (line) => {
    let event;
    try { event = JSON.parse(line); } catch {
      fixtureDiagnostics = `${fixtureDiagnostics}${line}\n`.slice(-8_000);
      process.stdout.write(`${line}\n`);
      return;
    }
    if (event.status === "building" || event.status === "built") {
      process.stdout.write(`[fixture] ${event.status} ${event.nextBuildDir}\n`);
    }
    if (event.status === "ready" && !readySettled) {
      readySettled = true;
      resolveReady(event);
    }
    if (event.status === "cleanup") {
      cleanupRecord = event;
      resolveCleanup(event);
    }
  });
  fixtureProcess.stderr.setEncoding("utf8");
  fixtureProcess.stderr.on("data", (chunk) => {
    fixtureDiagnostics = `${fixtureDiagnostics}${String(chunk)}`.slice(-8_000);
  });
  fixtureProcess.once("error", (error) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(error);
    }
  });
  fixtureProcess.once("exit", (code, signal) => {
    resolveExit({ code, signal });
    if (!readySettled) {
      readySettled = true;
      rejectReady(new Error(`Workspace fixture exited before readiness (code=${code}, signal=${signal}).`));
    }
  });

  const ready = await bounded(readyPromise, 600_000, "Workspace fixture startup and isolated production build");
  assert.equal(ready.chainId, 31337, "The real UI proof must use its isolated Anvil chain.");
  assert.match(ready.schema, /^bl_ui_[a-zA-Z0-9_]+$/, "The fixture must provide its uniquely named PostgreSQL schema.");
  assert.ok(
    ready.nextBuildDir.startsWith(join(root, "apps", "web", ".next-ui-test-")),
    "The fixture must build into its own disposable Next output directory.",
  );
  return ready;
}

async function jsonRpc(url, method, params = [], timeout = timeoutMs) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeout),
  });
  const body = await response.json();
  if (!response.ok || body.error) {
    throw new Error(`JSON-RPC ${method} failed with HTTP ${response.status}: ${body.error?.message ?? "missing result"}`);
  }
  return body.result;
}

async function setFixtureChainId(ready, chainId) {
  await jsonRpc(ready.rpcUrl, "anvil_setChainId", [chainId]);
  assert.equal(BigInt(await jsonRpc(ready.rpcUrl, "eth_chainId")), BigInt(chainId));
}

async function reserveTcpPort() {
  const server = createServer();
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const { port } = server.address();
  await new Promise((resolvePromise, rejectPromise) => server.close((error) => (
    error ? rejectPromise(error) : resolvePromise()
  )));
  return port;
}

function makeChain(ready) {
  return defineChain({
    id: ready.chainId,
    name: "BountyLock isolated UI Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [ready.rpcUrl] } },
  });
}

async function fundTestWallets(ready) {
  for (const account of signerAccounts.slice(1)) {
    await jsonRpc(ready.rpcUrl, "anvil_setBalance", [account.address, "0x56bc75e2d63100000"]);
  }
}

async function signWalletRequest(method, params, selectedAddress, currentChainId, ready) {
  if (Number(currentChainId) !== ready.chainId) {
    throw Object.assign(new Error("The test wallet is connected to the wrong chain."), { code: 4901 });
  }
  const account = signerAccounts.find((candidate) => candidate.address.toLowerCase() === String(selectedAddress).toLowerCase());
  if (!account) throw Object.assign(new Error("The selected test account is unavailable."), { code: 4100 });

  if (method === "personal_sign" || method === "eth_sign") {
    const addressParam = params.find((value) => typeof value === "string" && isAddress(value, { strict: false }));
    if (addressParam && addressParam.toLowerCase() !== account.address.toLowerCase()) {
      throw Object.assign(new Error("The test wallet cannot sign for another account."), { code: 4100 });
    }
    const messageValue = params.find((value) => typeof value === "string" && value.toLowerCase() !== account.address.toLowerCase());
    if (typeof messageValue !== "string") throw new Error("The wallet request did not contain a message.");
    if (method === "personal_sign") {
      const gate = walletSignGates.get(account.address.toLowerCase());
      if (gate) {
        walletSignGates.delete(account.address.toLowerCase());
        gate.markStarted({ address: account.address, method });
        await gate.released;
      }
    }
    const message = messageValue.startsWith("0x") ? hexToString(messageValue) : messageValue;
    walletLog.push({ method, address: account.address });
    return account.signMessage({ message });
  }

  if (method === "eth_signTypedData_v4") {
    const typedData = typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
    walletLog.push({ method, address: account.address });
    return account.signTypedData(typedData);
  }

  if (method === "eth_sendTransaction") {
    const transaction = params[0];
    if (!transaction || transaction.from?.toLowerCase() !== account.address.toLowerCase()) {
      throw Object.assign(new Error("Transaction sender does not match the selected test wallet."), { code: 4100 });
    }
    const requestGates = walletTransactionGates.get(account.address.toLowerCase());
    const requestGate = requestGates?.shift();
    if (requestGates?.length === 0) walletTransactionGates.delete(account.address.toLowerCase());
    if (requestGate) {
      requestGate.markStarted({ address: account.address, method, to: transaction.to ?? null });
      await requestGate.released;
    }
    walletEvents.emit("transactionRequested", {
      address: account.address,
      from: transaction.from ?? null,
      to: transaction.to ?? null,
    });
    const client = walletClients.get(account.address.toLowerCase());
    const hash = await client.sendTransaction({
      account,
      to: transaction.to,
      ...(transaction.data ? { data: transaction.data } : {}),
      ...(transaction.value ? { value: BigInt(transaction.value) } : {}),
      ...(transaction.gas ? { gas: BigInt(transaction.gas) } : {}),
      ...(transaction.gasPrice ? { gasPrice: BigInt(transaction.gasPrice) } : {}),
      ...(transaction.maxFeePerGas ? { maxFeePerGas: BigInt(transaction.maxFeePerGas) } : {}),
      ...(transaction.maxPriorityFeePerGas ? { maxPriorityFeePerGas: BigInt(transaction.maxPriorityFeePerGas) } : {}),
      ...(transaction.nonce !== undefined ? { nonce: Number(BigInt(transaction.nonce)) } : {}),
    });
    const submitted = { method, address: account.address, hash, to: transaction.to ?? null };
    walletLog.push(submitted);
    transactionHashes.push(hash);
    walletEvents.emit("transactionSent", submitted);
    return hash;
  }

  throw Object.assign(new Error(`Unsupported EIP-1193 request: ${method}`), { code: 4200 });
}

async function newWalletPage(ready, accountIndex) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const addresses = signerAccounts.map((account) => account.address);
  await context.addInitScript(({ chainId, addresses, initialAccount }) => {
    const handlers = new Map();
    const storageKey = "__bountylock_test_wallet";
    let authorized = false;
    let currentChainId = chainId;
    let selectedAccount = initialAccount;
    let rejectedMethod = null;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (saved && Number.isInteger(saved.selectedAccount)) selectedAccount = saved.selectedAccount;
      authorized = saved?.authorized === true;
    } catch {}
    const emit = (name, value) => {
      for (const listener of handlers.get(name) ?? []) listener(value);
    };
    const selectedAddress = () => addresses[selectedAccount];
    const provider = {
      isMetaMask: true,
      isConnected: () => true,
      async request({ method, params = [] }) {
        if (rejectedMethod === method) {
          rejectedMethod = null;
          throw Object.assign(new Error("User rejected the wallet request."), { code: 4001 });
        }
        if (method === "eth_chainId") return `0x${currentChainId.toString(16)}`;
        if (method === "net_version") return String(currentChainId);
        if (method === "eth_accounts") return authorized ? [selectedAddress()] : [];
        if (method === "eth_requestAccounts") {
          authorized = true;
          try { localStorage.setItem(storageKey, JSON.stringify({ authorized, selectedAccount })); } catch {}
          emit("connect", { chainId: `0x${currentChainId.toString(16)}` });
          emit("accountsChanged", [selectedAddress()]);
          return [selectedAddress()];
        }
        if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") {
          currentChainId = Number.parseInt(params[0]?.chainId, 16);
          emit("chainChanged", `0x${currentChainId.toString(16)}`);
          return null;
        }
        if (method === "wallet_revokePermissions") {
          authorized = false;
          try { localStorage.removeItem(storageKey); } catch {}
          emit("accountsChanged", []);
          return null;
        }
        if (method === "wallet_getPermissions") return authorized ? [{ parentCapability: "eth_accounts" }] : [];
        if (method === "wallet_requestPermissions") {
          authorized = true;
          try { localStorage.setItem(storageKey, JSON.stringify({ authorized, selectedAccount })); } catch {}
          emit("accountsChanged", [selectedAddress()]);
          return [{ parentCapability: "eth_accounts" }];
        }
        if (["personal_sign", "eth_sign", "eth_signTypedData_v4", "eth_sendTransaction"].includes(method)) {
          return window.__bountyLockTestWalletBridge(method, params, selectedAddress(), currentChainId);
        }
        throw Object.assign(new Error(`Unsupported EIP-1193 request: ${method}`), { code: 4200 });
      },
      on(name, listener) {
        const listeners = handlers.get(name) ?? new Set();
        listeners.add(listener);
        handlers.set(name, listeners);
        return provider;
      },
      removeListener(name, listener) {
        handlers.get(name)?.delete(listener);
        return provider;
      },
      removeAllListeners(name) {
        if (name) handlers.delete(name);
        else handlers.clear();
        return provider;
      },
    };
    Object.defineProperty(window, "ethereum", { configurable: true, value: provider });
    window.__bountyLockTestWallet = {
      selectAccount(index) {
        selectedAccount = index;
        try { localStorage.setItem(storageKey, JSON.stringify({ authorized, selectedAccount })); } catch {}
        emit("accountsChanged", authorized ? [selectedAddress()] : []);
      },
      setChain(chain) {
        currentChainId = Number(chain);
        emit("chainChanged", `0x${currentChainId.toString(16)}`);
      },
      disconnect() {
        authorized = false;
        try { localStorage.removeItem(storageKey); } catch {}
        emit("accountsChanged", []);
      },
      refuseNext(method) { rejectedMethod = method; },
    };
    window.dispatchEvent(new Event("ethereum#initialized"));
  }, { chainId: ready.chainId, addresses, initialAccount: accountIndex });

  const page = await context.newPage();
  await page.exposeBinding("__bountyLockTestWalletBridge", (_source, method, params, address, chainId) => (
    signWalletRequest(method, params, address, chainId, ready)
  ));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === ready.origin && url.pathname.startsWith("/api/")) {
      httpLog.push({ type: "request", method: request.method(), path: url.pathname });
    }
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === ready.origin && url.pathname.startsWith("/api/")) {
      httpLog.push({ type: "response", method: response.request().method(), path: url.pathname, status: response.status() });
    }
  });
  page.on("pageerror", (error) => actionLog.push({ name: "browser-pageerror", status: "failed", error: error.message }));
  return { context, page };
}

async function authenticate(page, address) {
  await page.goto(fixtureReady.origin, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  const authRegion = page.getByRole("region", { name: "제보함" });
  const connect = authRegion.getByRole("button", { name: "지갑 연결", exact: true });
  await connect.waitFor({ state: "visible", timeout: timeoutMs });
  await connect.click();
  const signIn = authRegion.getByRole("button", { name: "지갑 인증", exact: true });
  await signIn.waitFor({ state: "visible", timeout: timeoutMs });
  const verified = watch(page.waitForResponse((response) => (
    new URL(response.url()).pathname.endsWith("/api/auth/verify") && response.request().method() === "POST"
  ), { timeout: timeoutMs }));
  const projectsLoaded = watch(page.waitForResponse((response) => (
    new URL(response.url()).pathname === "/api/projects" && response.request().method() === "GET"
  ), { timeout: timeoutMs }));
  await signIn.click();
  const result = await verified;
  if (result.error) throw result.error;
  assert.equal(result.value.status(), 200, "Real signed wallet verification must return HTTP 200.");
  const projectsResult = await projectsLoaded;
  if (projectsResult.error) throw projectsResult.error;
  if (projectsResult.value.status() !== 200) {
    throw new Error(`Authenticated workspace project load failed: ${projectsResult.value.status()} ${await projectsResult.value.text()}`);
  }
  await page.getByText("새 프로젝트 만들기", { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
  assert.ok(walletLog.some((call) => call.method === "personal_sign" && call.address.toLowerCase() === address.toLowerCase()));
}

async function runCore(ready) {
  const chain = makeChain(ready);
  const publicClient = createPublicClient({ chain, transport: http(ready.rpcUrl) });
  for (const account of signerAccounts) {
    walletClients.set(account.address.toLowerCase(), createWalletClient({ account, chain, transport: http(ready.rpcUrl) }));
  }
  await fundTestWallets(ready);
  database = new Client({ connectionString: process.env.DATABASE_URL });
  await database.connect();
  await database.query(`SET search_path TO "${ready.schema}", public`);
  chromeDebugPort = scenario === "audit" ? await reserveTcpPort() : undefined;
  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    ...(chromeDebugPort ? { args: [`--remote-debugging-port=${chromeDebugPort}`] } : {}),
  });

  const owner = await newWalletPage(ready, 0);
  currentPage = owner.page;
  await action("owner signs in with a real wallet signature", () => authenticate(owner.page, signerAccounts[0].address));

  const projectTitle = `UI proof ${runId.slice(0, 8)}`;
  const reviewerAddresses = [signerAccounts[0].address, signerAccounts[1].address, signerAccounts[2].address];
  assert.equal(new Set(reviewerAddresses.map((value) => value.toLowerCase())).size, 3);
  assert.ok(reviewerAddresses.every((value) => !/^0x0{40}$/i.test(value)));
  await owner.page.getByText("새 프로젝트 만들기", { exact: true }).click();
  await owner.page.getByLabel("프로젝트 이름", { exact: true }).fill(projectTitle);
  await owner.page.getByLabel("설명", { exact: true }).fill("Isolated real-browser integration project.");
  await owner.page.getByLabel(/프로젝트 조건/).fill(JSON.stringify({ purpose: "product-ui-runner" }));
  for (let index = 0; index < reviewerAddresses.length; index += 1) {
    await owner.page.getByLabel(`검토자 ${index + 1} 지갑 주소`, { exact: true }).fill(reviewerAddresses[index]);
  }
  const projectReceiptGate = gateRealApiResponse(
    owner.page,
    `${ready.rpcUrl}/**`,
    (request) => {
      const body = request.postDataJSON();
      const calls = Array.isArray(body) ? body : [body];
      return calls.some((call) => call?.method === "eth_getTransactionReceipt");
    },
  );
  await projectReceiptGate.ready;
  const sent = once(walletEvents, "transactionSent");
  const registration = watch(owner.page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/projects" && response.request().method() === "POST";
  }, { timeout: 90_000 }));
  await action("owner creates a unique on-chain project", () => (
    owner.page.getByRole("button", { name: "프로젝트 생성", exact: true }).click()
  ));
  const [transaction] = await bounded(sent, 60_000, "Project creation wallet transaction");
  const heldReceiptResponse = await bounded(
    projectReceiptGate.reached,
    timeoutMs,
    "Project creation receipt RPC response",
  );
  assert.equal(heldReceiptResponse.response.status(), 200, "The gated receipt must come from the real local chain.");
  await owner.page.getByRole("heading", { name: "저장된 프로젝트 생성 거래 복구", exact: true })
    .waitFor({ state: "visible", timeout: timeoutMs });
  const pendingProjectSteps = await owner.page.locator(".bl-product__transaction-steps li").allTextContents();
  assert.ok(pendingProjectSteps.some((step) => step === "지갑 서명 요청 · 프로젝트 생성"));
  assert.ok(pendingProjectSteps.some((step) => step.includes("프로젝트 생성 해시 수신 · 전파됨")));
  assert.ok(pendingProjectSteps.some((step) => step.includes("프로젝트 생성 영수증 확인 중")));
  assert.equal(pendingProjectSteps.some((step) => step === "프로젝트 생성 및 서버 등록 완료"), false);
  await owner.page.getByText(/체인 영수증과 서버 확인이 끝나기 전까지 프로젝트 생성을 확정하지 않으며 새 거래는 보내지 않습니다\./)
    .waitFor({ state: "visible", timeout: timeoutMs });
  await capture(owner.page, "owner-project-broadcast-before-receipt.png");
  await projectReceiptGate.remove();
  const registrationResult = await registration;
  if (registrationResult.error) throw registrationResult.error;
  const response = registrationResult.value;
  assert.ok([200, 201].includes(response.status()), "Project registration API must succeed.");
  const body = await response.json();
  const projectSteps = owner.page.locator(".bl-product__transaction-steps");
  await projectSteps.getByText("프로젝트 생성 및 서버 등록 완료", { exact: true })
    .waitFor({ state: "visible", timeout: timeoutMs });
  const completedProjectSteps = await projectSteps.locator("li").allTextContents();
  assert.ok(completedProjectSteps.some((step) => step.includes("프로젝트 생성 영수증 mined")));
  assert.ok(completedProjectSteps.some((step) => step === "서버 프로젝트 등록 HTTP 요청 전송"));
  assert.ok(completedProjectSteps.some((step) => step === "프로젝트 생성 및 서버 등록 완료"));
  const projectId = body.project.id;
  assert.match(projectId, /^0x[0-9a-f]{64}$/i);
  assert.notEqual(projectId.toLowerCase(), `0x${"0".repeat(64)}`);
  assert.equal(body.project.owner.toLowerCase(), signerAccounts[0].address.toLowerCase());
  assert.deepEqual(
    body.project.reviewers.map((value) => value.toLowerCase()).sort(),
    reviewerAddresses.map((value) => value.toLowerCase()).sort(),
  );
  assert.equal(transaction.to?.toLowerCase(), ready.contractAddress.toLowerCase());
  const receipt = await bounded(
    publicClient.waitForTransactionReceipt({ hash: transaction.hash, timeout: 60_000 }),
    65_000,
    "Project creation receipt",
  );
  assert.equal(receipt.status, "success");
  const created = parseEventLogs({ abi: bountyLockAbi, logs: receipt.logs, strict: false })
    .find((event) => event.eventName === "ProjectCreated");
  assert.ok(created, "The receipt must include the real ProjectCreated event.");
  assert.equal(created.args.projectId.toLowerCase(), projectId.toLowerCase());
  const projectRows = await database.query(
    "SELECT project_id FROM projects WHERE project_id = $1",
    [Buffer.from(projectId.slice(2), "hex")],
  );
  assert.equal(projectRows.rowCount, 1);
  databaseAssertions.push({ assertion: "project receipt/event/PostgreSQL registration", passed: true, projectId, txHash: transaction.hash });
  await capture(owner.page, "owner-project-created.png");
  await owner.context.close();

  const researcher = await newWalletPage(ready, 3);
  currentPage = researcher.page;
  await action("researcher authenticates and submits against a known project ID", async () => {
    await authenticate(researcher.page, signerAccounts[3].address);
    const composer = researcher.page.getByText("새 비공개 제보 작성", { exact: true });
    if (await composer.count()) await composer.click();
    await capture(researcher.page, "researcher-known-project-id.png");
    const projectIdInput = researcher.page.getByLabel("프로젝트 ID", { exact: true });
    assert.equal(await projectIdInput.count(), 1, "A researcher must submit using a known project ID, not public discovery.");
    await projectIdInput.fill(projectId);
  });

  const reportTitle = `Private report ${runId.slice(0, 8)}`;
  const reportText = `Private report body ${runId}; test-only text must not be persisted in evidence or browser storage.`;
  const attachmentFilename = "민감한-첨부파일.txt";
  await researcher.page.getByLabel("제보 제목", { exact: true }).fill(reportTitle);
  await researcher.page.getByLabel(/제보 내용/).fill(reportText);
  const fileBytes = Buffer.from(`private attachment ${runId}`, "utf8");
  const fileHash = createHash("sha256").update(fileBytes).digest("hex");
  const fileInput = researcher.page.locator('input[type="file"]');
  assert.equal(await fileInput.count(), 1);
  await fileInput.setInputFiles({ name: attachmentFilename, mimeType: "text/plain", buffer: fileBytes });
  const reportResponse = watch(researcher.page.waitForResponse((item) => (
    new URL(item.url()).pathname === `/api/projects/${projectId}/reports` && item.request().method() === "POST"
  ), { timeout: timeoutMs }));
  const fileResponse = watch(researcher.page.waitForResponse((item) => (
    /\/api\/reports\/[^/]+\/attachments$/.test(new URL(item.url()).pathname) && item.request().method() === "POST"
  ), { timeout: timeoutMs }));
  await action("researcher submits private text and file through the UI", () => (
    researcher.page.getByRole("button", { name: /제보.*(제출|등록)/ }).click()
  ));
  const [reportResult, fileResult] = await action("report and attachment responses return successfully", async () => {
    const results = await Promise.all([reportResponse, fileResponse]);
    if (results[0].error) throw results[0].error;
    if (results[1].error) throw results[1].error;
    assert.ok([200, 201].includes(results[0].value.status()));
    assert.equal(results[1].value.status(), 201);
    return results.map((result) => result.value);
  });
  const [reportBody, attachment] = await action("report and attachment response bodies parse as JSON", async () => (
    Promise.all([
      bounded(reportResult.json(), timeoutMs, "Report response JSON"),
      bounded(fileResult.json(), timeoutMs, "Attachment response JSON"),
    ])
  ));
  const reportId = reportBody.report.id;
  assert.equal(attachment.filename, attachmentFilename);
  await action("private report and attachment match PostgreSQL state", async () => {
    const reportRows = await database.query(
      "SELECT project_id, author, title, confidential_text FROM reports WHERE report_id = $1 AND project_id = $2",
      [Buffer.from(reportId.slice(2), "hex"), Buffer.from(projectId.slice(2), "hex")],
    );
    assert.equal(reportRows.rowCount, 1);
    assert.equal(reportRows.rows[0].author.toLowerCase(), signerAccounts[3].address.toLowerCase());
    assert.equal(reportRows.rows[0].title, reportTitle);
    assert.equal(
      createHash("sha256").update(reportRows.rows[0].confidential_text).digest("hex"),
      createHash("sha256").update(reportText).digest("hex"),
      "The actual private report text must persist accurately.",
    );
    assert.equal(attachment.reportId.toLowerCase(), reportId.toLowerCase());
    const attachmentRows = await database.query(
      "SELECT original_name, byte_length FROM report_attachments WHERE attachment_id = $1 AND report_id = $2",
      [attachment.id, Buffer.from(reportId.slice(2), "hex")],
    );
    assert.equal(attachmentRows.rowCount, 1);
    assert.equal(attachmentRows.rows[0].original_name, attachmentFilename);
    assert.equal(Number(attachmentRows.rows[0].byte_length), fileBytes.length);
  });
  await action("private report text is absent from browser storage", async () => {
    const privateTextPersisted = await researcher.page.evaluate((text) => (
      Object.values(localStorage).some((value) => value.includes(text))
        || Object.values(sessionStorage).some((value) => value.includes(text))
    ), reportText);
    assert.equal(privateTextPersisted, false, "Private report text must not be stored in browser storage.");
  });
  await action("successful upload clears the native file input", async () => {
    const selectedFileCount = await fileInput.evaluate((input) => (input).files?.length ?? 0);
    assert.equal(selectedFileCount, 0);
  });
  databaseAssertions.push({
    assertion: "researcher-authored private report and attachment",
    passed: true,
    projectId,
    reportId,
    attachmentId: attachment.id,
    attachmentFilename,
    attachmentSha256: fileHash,
  });
  await capture(researcher.page, "researcher-report-submitted.png");
  return {
    researcher,
    projectId,
    reportId,
    attachmentId: attachment.id,
    attachmentFilename,
    attachmentSha256: fileHash,
    attachmentSize: fileBytes.length,
    projectTitle,
    reportTitle,
    reportText,
  };
}

async function verifyUnavailableHistory(ready, { reportId, reportTitle, fallbackTitle, expectedEvents, selectReport }) {
  const reviewer = await newWalletPage(ready, 1);
  const previousPage = currentPage;
  currentPage = reviewer.page;
  const historyPath = `/api/reports/${reportId}/history`;
  let tableRenamed = false;
  let failedStatus;
  let retryStatus;
  let retryHistoryCount;
  const historySection = reviewer.page.locator(".bl-product__report-history");
  const reviewers = reviewer.page.locator(".bl-product__reviewer");

  try {
    await authenticate(reviewer.page, signerAccounts[1].address);
    await selectReport(reviewer.page, fallbackTitle);
    const failedHistoryResponse = watch(reviewer.page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === historyPath && response.request().method() === "GET";
    }, { timeout: timeoutMs }));
    await database.query(`ALTER TABLE "${ready.schema}".chain_events RENAME TO chain_events_ui_fault`);
    tableRenamed = true;
    await selectReport(reviewer.page, reportTitle);

    const failedResult = await failedHistoryResponse;
    if (failedResult.error) throw failedResult.error;
    assert.equal(failedResult.value.status(), 503);
    failedStatus = failedResult.value.status();
    const failureBody = await failedResult.value.json();
    assert.equal(failureBody.error, "Database schema is not initialized; run npm run db:migrate.");

    await historySection.getByRole("alert").waitFor({ state: "visible", timeout: timeoutMs });
    assert.equal(
      (await historySection.getByRole("alert").textContent())?.trim(),
      "서버가 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
    );
    const reviewerStates = await reviewers.allTextContents();
    assert.equal(reviewerStates.length, 3);
    assert.ok(reviewerStates.every((text) => text.includes("확인 불가")));
    assert.ok(reviewerStates.every((text) => text.includes("서명 이력을 불러오지 못해 투표 여부를 알 수 없습니다.")));
    assert.equal(await reviewer.page.locator('[aria-label="검토 투표"]').count(), 0);
    assert.equal(await historySection.getByText("기록된 체인 거래가 없습니다.", { exact: true }).count(), 0);
    await capture(reviewer.page, "review-history-unavailable.png");
    await historySection.scrollIntoViewIfNeeded();
    await capture(reviewer.page, "review-history-retry-visible.png");
  } finally {
    if (tableRenamed) {
      await database.query(`ALTER TABLE "${ready.schema}".chain_events_ui_fault RENAME TO chain_events`);
    }
  }

  try {
    const retriedHistoryResponse = watch(reviewer.page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === historyPath && response.request().method() === "GET";
    }, { timeout: timeoutMs }));
    await reviewer.page.getByRole("button", { name: "이력 다시 불러오기", exact: true }).click();
    const retriedResult = await retriedHistoryResponse;
    if (retriedResult.error) throw retriedResult.error;
    assert.equal(retriedResult.value.status(), 200);
    retryStatus = retriedResult.value.status();
    const realHistory = await retriedResult.value.json();
    const retryEventNames = realHistory.history.map((entry) => entry.event);
    assert.deepEqual(retryEventNames, expectedEvents, "Retry must display only the fixture API's real chain events.");
    retryHistoryCount = retryEventNames.length;
    await historySection.getByText("보상 합의", { exact: true }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    assert.equal(await historySection.locator("li").count(), expectedEvents.length);
    assert.equal(await reviewer.page.locator('[aria-label="검토 투표"]').count(), 1);
    const reviewerStates = await reviewers.allTextContents();
    assert.ok(reviewerStates.every((text) => text.includes("아직 투표하지 않음")));
    databaseAssertions.push({
      assertion: "real history API failure remains unknown and non-votable, then retry displays actual chain events",
      passed: true,
      failedStatus,
      retryStatus,
      retryHistoryCount,
      retryEventNames,
      votingAvailableAfterRetry: true,
    });
    await capture(reviewer.page, "review-history-retried-empty.png");
  } finally {
    await reviewer.context.close();
    currentPage = previousPage;
  }
}

async function runAccess(ready) {
  const {
    researcher,
    projectId,
    reportId,
    attachmentId,
    attachmentFilename,
    attachmentSha256,
    attachmentSize,
    projectTitle,
    reportTitle,
    reportText,
  } = await runCore(ready);
  const page = researcher.page;
  currentPage = page;
  await page.getByText(reportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });

  const directApiRequest = async (pathname, { method = "GET", headers = {}, body } = {}) => {
    const response = await fetch(new URL(pathname, ready.origin), {
      method,
      headers: { Origin: ready.origin, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    httpLog.push({ type: "direct-response", method, path: new URL(pathname, ready.origin).pathname, status: response.status });
    return response;
  };
  const authForContext = async (context) => {
    const cookies = await context.cookies(ready.origin);
    const sessionCookie = cookies.find((cookie) => cookie.name === "bl_session");
    const csrfCookie = cookies.find((cookie) => cookie.name === "bl_csrf");
    assert.ok(sessionCookie?.value, "Authentication must persist a session cookie.");
    assert.ok(csrfCookie?.value, "Authentication must persist a CSRF cookie.");
    return {
      sessionCookie,
      csrfCookie,
      cookieHeader: `${sessionCookie.name}=${sessionCookie.value}; ${csrfCookie.name}=${csrfCookie.value}`,
      sessionHash: createHash("sha256").update(sessionCookie.value).digest(),
    };
  };
  const researcherAuth = await authForContext(researcher.context);
  const { sessionCookie, csrfCookie, cookieHeader, sessionHash } = researcherAuth;
  assert.equal(sessionCookie.httpOnly, true, "The session cookie must be inaccessible to page scripts.");
  assert.equal(csrfCookie.httpOnly, false, "The CSRF cookie must be readable by the UI.");

  const updatedProjectTitle = `${projectTitle} owner edit ${runId.slice(0, 8)}`;
  const updatedProjectDescription = "Updated by the authenticated project owner.";
  const updatedProjectConditions = { severity: ["critical"], source: "owner-ui", revision: 1 };
  const owner = await newWalletPage(ready, 0);
  let reviewer;
  let reviewerAuth;
  currentPage = owner.page;
  await action("project owner edits metadata through the product UI", async () => {
    await authenticate(owner.page, signerAccounts[0].address);
    const navigation = owner.page.getByRole("navigation", { name: "워크스페이스 탐색" });
    const settingsButton = navigation.getByRole("button", { name: "프로젝트 설정", exact: true });
    await settingsButton.waitFor({ state: "visible", timeout: timeoutMs });
    await settingsButton.click();
    await owner.page.getByRole("heading", { name: "프로젝트 정보 수정" }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    await owner.page.getByRole("textbox", { name: "프로젝트 이름", exact: true }).fill(updatedProjectTitle);
    await owner.page.getByRole("textbox", { name: "설명", exact: true }).fill(updatedProjectDescription);
    await owner.page.getByRole("textbox", { name: "프로젝트 조건 (JSON 객체)", exact: true })
      .fill(JSON.stringify(updatedProjectConditions));
    const updated = watch(owner.page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api/projects/${projectId}` &&
      response.request().method() === "PATCH"
    ), { timeout: timeoutMs }));
    await owner.page.getByRole("button", { name: "프로젝트 정보 저장", exact: true }).click();
    const result = await updated;
    if (result.error) throw result.error;
    assert.equal(result.value.status(), 200);
    const body = await result.value.json();
    assert.equal(body.project.id.toLowerCase(), projectId.toLowerCase());
    assert.equal(body.project.owner.toLowerCase(), signerAccounts[0].address.toLowerCase());
    assert.equal(body.project.title, updatedProjectTitle);
    assert.equal(body.project.description, updatedProjectDescription);
    assert.deepEqual(body.project.conditions, updatedProjectConditions);
    await owner.page.getByRole("status")
      .filter({ hasText: "프로젝트 정보를 저장했습니다." })
      .last()
      .waitFor({ state: "visible", timeout: timeoutMs });
    const saveButton = owner.page.getByRole("button", { name: "프로젝트 정보 저장", exact: true });
    await saveButton.waitFor({ state: "visible", timeout: timeoutMs });
    assert.equal(await saveButton.isEnabled(), true, "A completed metadata save must not leave the form disabled.");
    const persisted = await database.query(
      "SELECT owner, title, description, conditions FROM projects WHERE project_id = $1",
      [Buffer.from(projectId.slice(2), "hex")],
    );
    assert.equal(persisted.rowCount, 1);
    assert.equal(persisted.rows[0].owner.toLowerCase(), signerAccounts[0].address.toLowerCase());
    assert.equal(persisted.rows[0].title, updatedProjectTitle);
    assert.equal(persisted.rows[0].description, updatedProjectDescription);
    assert.deepEqual(persisted.rows[0].conditions, updatedProjectConditions);
    databaseAssertions.push({ assertion: "owner UI metadata update matches the persisted project row", passed: true, projectId });
    await capture(owner.page, "owner-project-metadata-updated.png");
  });

  await action("reviewer can inspect the project but cannot edit metadata", async () => {
    reviewer = await newWalletPage(ready, 1);
    currentPage = reviewer.page;
    await authenticate(reviewer.page, signerAccounts[1].address);
    await reviewer.page.getByRole("combobox", { name: "프로젝트 선택" }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    const navigation = reviewer.page.getByRole("navigation", { name: "워크스페이스 탐색" });
    assert.equal(await navigation.getByRole("button", { name: "프로젝트 설정", exact: true }).count(), 0);
    reviewerAuth = await authForContext(reviewer.context);
    const projectResponse = await directApiRequest(`/api/projects/${projectId}`, {
      headers: { Cookie: reviewerAuth.cookieHeader },
    });
    assert.equal(projectResponse.status, 200);
    const projectBody = await projectResponse.json();
    assert.equal(projectBody.project.title, updatedProjectTitle);
    assert.equal(projectBody.project.owner.toLowerCase(), signerAccounts[0].address.toLowerCase());
    const editResponse = await directApiRequest(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: {
        Cookie: reviewerAuth.cookieHeader,
        "X-CSRF-Token": reviewerAuth.csrfCookie.value,
        "Content-Type": "application/json",
      },
      body: { title: "Reviewer overwrite attempt" },
    });
    assert.equal(editResponse.status, 403, "A designated reviewer must not overwrite owner metadata.");
    databaseAssertions.push({ assertion: "reviewer can read but cannot edit project metadata", passed: true, projectId });
    await capture(reviewer.page, "reviewer-project-access.png");
  });

  await action("researcher sees no finance data or project-management access", async () => {
    const navigation = page.getByRole("navigation", { name: "워크스페이스 탐색" });
    assert.equal(await navigation.getByRole("button", { name: "프로젝트 설정", exact: true }).count(), 0);
    assert.equal(await navigation.getByRole("button", { name: "보상 및 자금", exact: true }).count(), 0);
    const projectsResponse = await directApiRequest("/api/projects", {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(projectsResponse.status, 200);
    const projectsBody = await projectsResponse.json();
    const authoredProject = projectsBody.projects.find((project) => project.id.toLowerCase() === projectId.toLowerCase());
    assert.ok(authoredProject, "A researcher may see the project attached to their own report.");
    assert.equal(authoredProject.title, updatedProjectTitle);
    assert.equal(authoredProject.availableBalance, null);
    assert.equal(authoredProject.reservedBalance, null);
    const privateProjectResponse = await directApiRequest(`/api/projects/${projectId}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(privateProjectResponse.status, 404, "A researcher must not read owner/reviewer project details.");
    const editResponse = await directApiRequest(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: {
        Cookie: cookieHeader,
        "X-CSRF-Token": csrfCookie.value,
        "Content-Type": "application/json",
      },
      body: { title: "Researcher overwrite attempt" },
    });
    assert.equal(editResponse.status, 404, "An unaffiliated researcher must not edit project metadata.");
    databaseAssertions.push({ assertion: "researcher sees the authored project without finance or management privileges", passed: true, projectId });
    await capture(page, "researcher-project-access.png");
  });

  const ownerAuth = await authForContext(owner.context);
  const ownerProjectResponse = await directApiRequest(`/api/projects/${projectId}`, {
    headers: { Cookie: ownerAuth.cookieHeader },
  });
  assert.equal(ownerProjectResponse.status, 200);
  const ownerProjectBody = await ownerProjectResponse.json();
  assert.equal(ownerProjectBody.project.title, updatedProjectTitle);
  assert.notEqual(ownerProjectBody.project.availableBalance, null);
  assert.notEqual(ownerProjectBody.project.reservedBalance, null);

  const otherReportTitle = `Other author report ${runId.slice(0, 8)}`;
  const otherReportText = `Private text belonging only to another author ${runId}.`;
  let secondResearcher;
  let secondResearcherAuth;
  let otherReportId;
  await action("second researcher submits a separate private report through the UI", async () => {
    secondResearcher = await newWalletPage(ready, 4);
    currentPage = secondResearcher.page;
    await authenticate(secondResearcher.page, signerAccounts[4].address);
    const composer = secondResearcher.page.getByText("새 비공개 제보 작성", { exact: true });
    if (await composer.count()) await composer.click();
    await secondResearcher.page.getByLabel("프로젝트 ID", { exact: true }).fill(projectId);
    await secondResearcher.page.getByLabel("제보 제목", { exact: true }).fill(otherReportTitle);
    await secondResearcher.page.getByLabel(/제보 내용/).fill(otherReportText);
    const submitted = watch(secondResearcher.page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api/projects/${projectId}/reports` &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    await secondResearcher.page.getByRole("button", { name: /제보.*(제출|등록)/ }).click();
    const result = await submitted;
    if (result.error) throw result.error;
    assert.equal(result.value.status(), 201);
    const body = await result.value.json();
    otherReportId = body.report.id;
    assert.equal(body.report.author.toLowerCase(), signerAccounts[4].address.toLowerCase());
    const persisted = await database.query(
      "SELECT author, title, confidential_text FROM reports WHERE report_id = $1",
      [Buffer.from(otherReportId.slice(2), "hex")],
    );
    assert.equal(persisted.rowCount, 1);
    assert.equal(persisted.rows[0].author.toLowerCase(), signerAccounts[4].address.toLowerCase());
    assert.equal(persisted.rows[0].title, otherReportTitle);
    assert.equal(persisted.rows[0].confidential_text, otherReportText);
    secondResearcherAuth = await authForContext(secondResearcher.context);
    databaseAssertions.push({ assertion: "second author report persists separately under its author identity", passed: true, projectId, reportId: otherReportId });
    await capture(secondResearcher.page, "second-author-report-submitted.png");
    currentPage = page;
  });

  await action("cancel old-wallet verification when identity changes", async () => {
    const oldAddress = signerAccounts[4].address;
    const newAddress = signerAccounts[3].address;
    const racingResearcher = await newWalletPage(ready, 4);
    const signerGate = gateNextPersonalSign(oldAddress);
    let lockClient;
    let commitObserver;
    let challengeLocked = false;
    let oldVerifyFailureObserver;
    let commitNotificationListener;

    try {
      await racingResearcher.page.goto(ready.origin, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      const authRegion = racingResearcher.page.getByRole("region", { name: "제보함" });
      await authRegion.getByRole("button", { name: "지갑 연결", exact: true }).click();
      const oldSignIn = authRegion.getByRole("button", { name: "지갑 인증", exact: true });
      await oldSignIn.waitFor({ state: "visible", timeout: timeoutMs });
      const oldChallengeResponse = watch(racingResearcher.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/challenge" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      const signerRequest = bounded(signerGate.started, timeoutMs, "Gated old-wallet signature request");
      await oldSignIn.click();
      const [challengeResult, signerStarted] = await Promise.all([oldChallengeResponse, signerRequest]);
      if (challengeResult.error) throw challengeResult.error;
      assert.equal(challengeResult.value.status(), 200);
      assert.equal(signerStarted.address.toLowerCase(), oldAddress.toLowerCase());
      const oldChallenge = await challengeResult.value.json();
      const oldNonceHash = createHash("sha256").update(oldChallenge.nonce).digest();
      const oldNonceHashHex = oldNonceHash.toString("hex");
      const signalSuffix = runId.replaceAll("-", "").slice(0, 20);
      const commitChannel = `bl_verify_${signalSuffix}`;
      const commitFunction = `ui_verify_commit_${signalSuffix}`;
      const commitTrigger = `ui_verify_commit_trigger_${signalSuffix}`;
      await database.query(`
        CREATE FUNCTION "${ready.schema}"."${commitFunction}"()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          IF encode(NEW.nonce_hash, 'hex') = '${oldNonceHashHex}' THEN
            PERFORM pg_notify('${commitChannel}', '${oldNonceHashHex}');
          END IF;
          RETURN NEW;
        END;
        $$`);
      await database.query(`
        CREATE TRIGGER "${commitTrigger}"
        AFTER UPDATE OF consumed_at ON "${ready.schema}".auth_challenges
        FOR EACH ROW
        WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
        EXECUTE FUNCTION "${ready.schema}"."${commitFunction}"()`);
      commitObserver = new Client({ connectionString: process.env.DATABASE_URL });
      await commitObserver.connect();
      await commitObserver.query(`LISTEN "${commitChannel}"`);
      const oldVerifyCommitSignal = new Promise((resolve) => {
        commitNotificationListener = (notification) => {
          if (notification.channel !== commitChannel || notification.payload !== oldNonceHashHex) return;
          commitObserver.off("notification", commitNotificationListener);
          resolve(notification);
        };
        commitObserver.on("notification", commitNotificationListener);
      });

      lockClient = new Client({ connectionString: process.env.DATABASE_URL });
      await lockClient.connect();
      await lockClient.query(`SET search_path TO "${ready.schema}", public`);
      await lockClient.query("BEGIN");
      challengeLocked = true;
      const lockedChallenge = await lockClient.query(
        "SELECT address FROM auth_challenges WHERE nonce_hash = $1 FOR UPDATE",
        [oldNonceHash],
      );
      assert.equal(lockedChallenge.rowCount, 1);
      assert.equal(lockedChallenge.rows[0].address.toLowerCase(), oldAddress.toLowerCase());

      const oldVerifyRequest = watch(racingResearcher.page.waitForRequest((request) => {
        if (new URL(request.url()).pathname !== "/api/auth/verify" || request.method() !== "POST") return false;
        try { return request.postDataJSON().nonce === oldChallenge.nonce; } catch { return false; }
      }, { timeout: timeoutMs }));
      oldVerifyFailureObserver = observeRequestFailure(racingResearcher.page, (request) => {
        if (new URL(request.url()).pathname !== "/api/auth/verify" || request.method() !== "POST") return false;
        try { return request.postDataJSON().nonce === oldChallenge.nonce; } catch { return false; }
      });
      signerGate.release();
      const oldRequestResult = await oldVerifyRequest;
      if (oldRequestResult.error) throw oldRequestResult.error;
      assert.equal(oldRequestResult.value.postDataJSON().nonce, oldChallenge.nonce);

      await racingResearcher.page.evaluate((index) => window.__bountyLockTestWallet.selectAccount(index), 3);
      const oldVerifyFailure = await bounded(
        oldVerifyFailureObserver.promise,
        timeoutMs,
        "Old-wallet verification cancellation on account change",
      );
      const oldVerifyFailureDetails = oldVerifyFailure.failure();
      assert.match(oldVerifyFailureDetails?.errorText ?? "", /ERR_ABORTED/);
      const newSignIn = authRegion.getByRole("button", { name: "지갑 인증", exact: true });
      await newSignIn.waitFor({ state: "visible", timeout: timeoutMs });
      const newVerifyRequest = watch(racingResearcher.page.waitForRequest((request) => {
        if (new URL(request.url()).pathname !== "/api/auth/verify" || request.method() !== "POST") return false;
        try { return request.postDataJSON().nonce !== oldChallenge.nonce; } catch { return false; }
      }, { timeout: timeoutMs }));
      const newVerifyResponse = watch(racingResearcher.page.waitForResponse((response) => {
        if (new URL(response.url()).pathname !== "/api/auth/verify" || response.request().method() !== "POST") return false;
        try { return response.request().postDataJSON().nonce !== oldChallenge.nonce; } catch { return false; }
      }, { timeout: timeoutMs }));
      const newChallengeResponse = watch(racingResearcher.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/challenge" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      await newSignIn.click();
      const newChallengeResult = await newChallengeResponse;
      if (newChallengeResult.error) throw newChallengeResult.error;
      assert.equal(newChallengeResult.value.status(), 200);
      const newChallenge = await newChallengeResult.value.json();
      const newVerifyRequestResult = await newVerifyRequest;
      if (newVerifyRequestResult.error) throw newVerifyRequestResult.error;
      assert.equal(newVerifyRequestResult.value.postDataJSON().nonce, newChallenge.nonce);
      const newVerifyResult = await newVerifyResponse;
      if (newVerifyResult.error) throw newVerifyResult.error;
      assert.equal(newVerifyResult.value.status(), 200);
      const newVerifyBody = await newVerifyResult.value.json();
      assert.equal(newVerifyBody.address.toLowerCase(), newAddress.toLowerCase());
      assert.match(await newVerifyResult.value.headerValue("set-cookie"), /bl_session=/);
      assert.match(await newVerifyResult.value.headerValue("set-cookie"), /bl_csrf=/);
      await racingResearcher.page.getByText(reportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });

      const principalForCurrentCookies = async () => {
        const auth = await authForContext(racingResearcher.context);
        const session = await database.query(
          "SELECT address FROM auth_sessions WHERE token_hash = $1 AND expires_at > now()",
          [auth.sessionHash],
        );
        assert.equal(session.rowCount, 1, "The browser's actual HttpOnly cookie must identify a live server session.");
        return {
          address: session.rows[0].address,
          sessionHttpOnly: auth.sessionCookie.httpOnly,
          csrfReadable: !auth.csrfCookie.httpOnly,
        };
      };
      const readPrivateReport = async (id) => racingResearcher.page.evaluate(async (reportId) => {
        const response = await fetch(`/api/reports/${reportId}`, { cache: "no-store" });
        const body = response.ok ? await response.json() : null;
        return {
          status: response.status,
          reportId: body?.report?.id ?? null,
          author: body?.report?.author?.toLowerCase() ?? null,
          privateTextReturned: typeof body?.report?.text === "string",
        };
      }, id);
      const newCookiePrincipal = await principalForCurrentCookies();
      assert.equal(newCookiePrincipal.address.toLowerCase(), newAddress.toLowerCase());
      const readsBeforeRelease = {
        walletAddress: (await racingResearcher.page.evaluate(async () => (
          (await window.ethereum.request({ method: "eth_accounts" }))[0]
        ))).toLowerCase(),
        currentResearcher: await readPrivateReport(reportId),
        previousResearcher: await readPrivateReport(otherReportId),
      };
      assert.equal(readsBeforeRelease.walletAddress, newAddress.toLowerCase());
      assert.equal(readsBeforeRelease.currentResearcher.status, 200);
      assert.equal(readsBeforeRelease.currentResearcher.author, newAddress.toLowerCase());
      assert.equal(readsBeforeRelease.currentResearcher.privateTextReturned, true);
      assert.equal(readsBeforeRelease.previousResearcher.status, 404);

      const verificationQuery = "UPDATE auth_challenges SET consumed_at = now() WHERE nonce_hash = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING address, chain_id";
      const blockedVerify = await database.query(
        `SELECT pid, application_name, query, wait_event_type, wait_event FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
            AND datname = current_database()
            AND application_name = $1
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query = $2
            AND $3::integer = ANY(pg_blocking_pids(pid))`,
        [ready.databaseApplicationName, verificationQuery, lockClient.processID],
      );
      assert.equal(
        blockedVerify.rowCount,
        1,
        "The exact fixture verification statement must be blocked by this test's locked nonce row before release.",
      );
      const beforeReleasePrincipal = await principalForCurrentCookies();
      assert.equal(beforeReleasePrincipal.address.toLowerCase(), newAddress.toLowerCase());

      const oldVerifyCommit = bounded(
        oldVerifyCommitSignal,
        timeoutMs,
        "Old-wallet verification transaction commit notification",
      );
      await lockClient.query("COMMIT");
      challengeLocked = false;
      const commitNotification = await oldVerifyCommit;
      assert.equal(commitNotification.channel, commitChannel);
      assert.equal(commitNotification.payload, oldNonceHashHex);
      await database.query(`DROP TRIGGER "${commitTrigger}" ON "${ready.schema}".auth_challenges`);
      await database.query(`DROP FUNCTION "${ready.schema}"."${commitFunction}"()`);
      const afterReleasePrincipal = await principalForCurrentCookies();
      assert.equal(afterReleasePrincipal.address.toLowerCase(), newAddress.toLowerCase());
      const readsAfterRelease = {
        walletAddress: (await racingResearcher.page.evaluate(async () => (
          (await window.ethereum.request({ method: "eth_accounts" }))[0]
        ))).toLowerCase(),
        currentResearcher: await readPrivateReport(reportId),
        previousResearcher: await readPrivateReport(otherReportId),
      };
      assert.equal(readsAfterRelease.walletAddress, newAddress.toLowerCase());
      assert.equal(readsAfterRelease.currentResearcher.status, 200);
      assert.equal(readsAfterRelease.currentResearcher.author, newAddress.toLowerCase());
      assert.equal(readsAfterRelease.previousResearcher.status, 404);
      assert.equal(await racingResearcher.page.getByText(reportText, { exact: true }).count(), 1);
      await capture(racingResearcher.page, "new-wallet-session-after-old-verify-abort.png");
      databaseAssertions.push({
        assertion: "identity change aborts the old verify request and preserves current cookies and private GET principal",
        passed: true,
        oldAddress,
        newAddress,
        oldVerifyFailure: oldVerifyFailureDetails.errorText,
        oldVerifyTransactionCommitted: true,
        completionSignal: "test-owned PostgreSQL notification delivered after commit for the exact old challenge nonce",
        blockedBackendPid: blockedVerify.rows[0].pid,
        blockingClientPid: lockClient.processID,
        blockedWaitEventType: blockedVerify.rows[0].wait_event_type,
        blockedWaitEvent: blockedVerify.rows[0].wait_event,
        newCookiePrincipal: newCookiePrincipal.address,
        beforeReleasePrincipal: beforeReleasePrincipal.address,
        afterReleasePrincipal: afterReleasePrincipal.address,
        readsBeforeRelease,
        readsAfterRelease,
      });
    } finally {
      signerGate.release();
      oldVerifyFailureObserver?.dispose();
      if (challengeLocked) await lockClient.query("ROLLBACK").catch(() => {});
      if (lockClient) await lockClient.end();
      if (commitNotificationListener) commitObserver?.off("notification", commitNotificationListener);
      if (commitObserver) await commitObserver.end().catch(() => {});
      await racingResearcher.context.close();
    }
  });

  await action("discard project preparation after wallet switch", async () => {
    const projectOwner = await newWalletPage(ready, 0);
    const projectTitleForRace = `Stale preparation ${runId.slice(0, 8)}`;
    const reviewerAddresses = [signerAccounts[0].address, signerAccounts[1].address, signerAccounts[2].address];
    const gate = gateRealApiResponse(projectOwner.page, "**/api/projects/prepare");
    const walletRequests = [];
    const recordWalletRequest = (request) => walletRequests.push(request);

    try {
      await authenticate(projectOwner.page, signerAccounts[0].address);
      await projectOwner.page.getByText("새 프로젝트 만들기", { exact: true }).click();
      await projectOwner.page.getByLabel("프로젝트 이름", { exact: true }).fill(projectTitleForRace);
      await projectOwner.page.getByLabel("설명", { exact: true }).fill("Stale response identity-boundary proof.");
      await projectOwner.page.getByLabel(/프로젝트 조건/).fill(JSON.stringify({ purpose: "stale-prepare-proof" }));
      for (let index = 0; index < reviewerAddresses.length; index += 1) {
        await projectOwner.page.getByLabel(`검토자 ${index + 1} 지갑 주소`, { exact: true }).fill(reviewerAddresses[index]);
      }
      await gate.ready;
      walletEvents.on("transactionRequested", recordWalletRequest);
      await projectOwner.page.getByRole("button", { name: "프로젝트 생성", exact: true }).click();
      const prepared = await bounded(gate.reached, timeoutMs, "Real project prepare response");
      assert.equal(prepared.response.status(), 200);
      const preparedRequest = prepared.request.postDataJSON();
      assert.match(preparedRequest.projectId, /^0x[0-9a-f]{64}$/i);
      assert.deepEqual(
        preparedRequest.reviewers.map((address) => address.toLowerCase()).sort(),
        reviewerAddresses.map((address) => address.toLowerCase()).sort(),
      );

      await projectOwner.page.evaluate(() => window.__bountyLockTestWallet.selectAccount(3));
      await projectOwner.page.getByRole("heading", { name: "서버 challenge에 서명해 주세요" }).waitFor({
        state: "visible",
        timeout: timeoutMs,
      });
      const deliveredPreparation = watch(projectOwner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/projects/prepare" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      const newChallenge = watch(projectOwner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/challenge" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      const newVerification = watch(projectOwner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/verify" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      gate.release();
      await projectOwner.page.getByRole("region", { name: "제보함" })
        .getByRole("button", { name: "지갑 인증", exact: true })
        .click();
      const deliveredResult = await deliveredPreparation;
      if (deliveredResult.error) throw deliveredResult.error;
      assert.equal(deliveredResult.value.status(), 200);
      const [challengeResult, verificationResult] = await Promise.all([newChallenge, newVerification]);
      if (challengeResult.error) throw challengeResult.error;
      if (verificationResult.error) throw verificationResult.error;
      assert.equal(challengeResult.value.status(), 200);
      assert.equal(verificationResult.value.status(), 200);
      const verificationBody = await verificationResult.value.json();
      assert.equal(verificationBody.address.toLowerCase(), signerAccounts[3].address.toLowerCase());
      assert.equal(walletRequests.length, 0, "A stale project response must not reach the wallet after account change.");
      const unregistered = await database.query(
        "SELECT 1 FROM projects WHERE project_id = $1",
        [Buffer.from(preparedRequest.projectId.slice(2), "hex")],
      );
      assert.equal(unregistered.rowCount, 0, "A stale project response must not register metadata.");
      databaseAssertions.push({
        assertion: "real project prepare response is discarded after wallet identity changes",
        passed: true,
        preparedBy: signerAccounts[0].address,
        submittedBy: signerAccounts[3].address,
        projectId: preparedRequest.projectId,
        realPrepareStatus: prepared.response.status(),
        newWalletVerifyStatus: verificationResult.value.status(),
        walletRequestsAfterSwitch: walletRequests.length,
        metadataRegistered: false,
      });
    } finally {
      walletEvents.off("transactionRequested", recordWalletRequest);
      await gate.remove();
      await projectOwner.context.close();
    }
  });

  await action("authorized staff search private text and retrieve report files and history", async () => {
    assert.ok(reviewerAuth);
    assert.ok(otherReportId);
    const reportsPath = `/api/projects/${projectId}/reports`;
    const searchReports = async (auth, query) => {
      const response = await directApiRequest(`${reportsPath}?query=${encodeURIComponent(query)}`, {
        headers: { Cookie: auth.cookieHeader },
      });
      assert.equal(response.status, 200);
      return response.json();
    };

    for (const [role, auth] of [["owner", ownerAuth], ["reviewer", reviewerAuth]]) {
      for (const query of [otherReportTitle, otherReportText]) {
        const search = await searchReports(auth, query);
        assert.deepEqual(search.reports.map((report) => report.id.toLowerCase()), [otherReportId.toLowerCase()], `${role} search must match confidential report text or title.`);
        assert.equal("text" in search.reports[0], false, "Search results must not include report bodies.");
      }
    }
    const reportTextSearch = reportText.slice(0, 80);
    for (const [query, expectedId] of [[reportTitle, reportId], [reportTextSearch, reportId]]) {
      const search = await searchReports(researcherAuth, query);
      assert.deepEqual(search.reports.map((report) => report.id.toLowerCase()), [expectedId.toLowerCase()]);
    }
    for (const query of [otherReportTitle, otherReportText]) {
      const search = await searchReports(researcherAuth, query);
      assert.deepEqual(search.reports, [], "A researcher must not discover another author's report by title or private text.");
      const otherAuthorSearch = await searchReports(secondResearcherAuth, query === otherReportTitle ? reportTitle : reportTextSearch);
      assert.deepEqual(otherAuthorSearch.reports, [], "A second researcher must not discover the first author's report.");
    }

    const authorizedRoles = [["owner", ownerAuth], ["reviewer", reviewerAuth], ["author", researcherAuth]];
    for (const [role, auth] of authorizedRoles) {
      const detailResponse = await directApiRequest(`/api/reports/${reportId}`, {
        headers: { Cookie: auth.cookieHeader },
      });
      assert.equal(detailResponse.status, 200, `${role} must be allowed to read the private report.`);
      const detail = await detailResponse.json();
      assert.equal(detail.report.text, reportText);
      assert.deepEqual(detail.attachments.map((item) => item.id), [attachmentId]);

      const historyResponse = await directApiRequest(`/api/reports/${reportId}/history`, {
        headers: { Cookie: auth.cookieHeader },
      });
      assert.equal(historyResponse.status, 200, `${role} must be allowed to read report history.`);
      const history = await historyResponse.json();
      assert.deepEqual(history.history, []);

      const download = await directApiRequest(`/api/reports/${reportId}/attachments/${attachmentId}`, {
        headers: { Cookie: auth.cookieHeader },
      });
      assert.equal(download.status, 200, `${role} must be allowed to download the authorized attachment.`);
      assert.equal(download.headers.get("content-type"), "text/plain");
      assert.equal(download.headers.get("content-length"), String(attachmentSize));
      const encodedFilename = encodeURIComponent(attachmentFilename).replace(/['()*]/g, (character) => (
        `%${character.charCodeAt(0).toString(16).toUpperCase()}`
      ));
      const fallbackFilename = attachmentFilename.replace(/[^\x20-\x7E]|["\\]/g, "_");
      assert.equal(
        download.headers.get("content-disposition"),
        `attachment; filename="${fallbackFilename}"; filename*=UTF-8''${encodedFilename}`,
      );
      const content = Buffer.from(await download.arrayBuffer());
      assert.equal(createHash("sha256").update(content).digest("hex"), attachmentSha256);
    }
    const browserDownloadReady = page.waitForEvent("download", { timeout: timeoutMs });
    await page.getByRole("link", { name: `${attachmentFilename} 다운로드`, exact: true }).click();
    const browserDownload = await browserDownloadReady;
    assert.equal(browserDownload.suggestedFilename(), attachmentFilename);
    const browserDownloadPath = await browserDownload.path();
    assert.ok(browserDownloadPath);
    assert.equal(
      createHash("sha256").update(await readFile(browserDownloadPath)).digest("hex"),
      attachmentSha256,
    );

    const firstResearcherSeesOtherReport = await directApiRequest(`/api/reports/${otherReportId}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(firstResearcherSeesOtherReport.status, 404);
    const firstResearcherSeesOtherHistory = await directApiRequest(`/api/reports/${otherReportId}/history`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(firstResearcherSeesOtherHistory.status, 404);
    const secondResearcherDownloadsFirstReportAttachment = await directApiRequest(`/api/reports/${reportId}/attachments/${attachmentId}`, {
      headers: { Cookie: secondResearcherAuth.cookieHeader },
    });
    assert.equal(secondResearcherDownloadsFirstReportAttachment.status, 404);
    const secondResearcherReadsFirstReport = await directApiRequest(`/api/reports/${reportId}`, {
      headers: { Cookie: secondResearcherAuth.cookieHeader },
    });
    assert.equal(secondResearcherReadsFirstReport.status, 404);
    const secondResearcherReadsFirstHistory = await directApiRequest(`/api/reports/${reportId}/history`, {
      headers: { Cookie: secondResearcherAuth.cookieHeader },
    });
    assert.equal(secondResearcherReadsFirstHistory.status, 404);

    const ownerNavigation = owner.page.getByRole("navigation", { name: "워크스페이스 탐색" });
    await ownerNavigation.getByRole("button", { name: "제보함", exact: true }).click();
    const ownerSearchBox = owner.page.getByRole("searchbox", { name: "제보 검색" });
    await ownerSearchBox.waitFor({ state: "visible", timeout: timeoutMs });
    const ownerSearchResponse = watch(owner.page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === reportsPath && url.searchParams.get("query") === otherReportText;
    }, { timeout: timeoutMs }));
    await ownerSearchBox.fill(otherReportText);
    const ownerSearchResult = await ownerSearchResponse;
    if (ownerSearchResult.error) throw ownerSearchResult.error;
    assert.equal(ownerSearchResult.value.status(), 200);
    assert.deepEqual((await ownerSearchResult.value.json()).reports.map((report) => report.id.toLowerCase()), [otherReportId.toLowerCase()]);
    await owner.page.getByRole("button", { name: new RegExp(otherReportTitle) }).click();
    await owner.page.getByText(otherReportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
    await capture(owner.page, "owner-authorized-private-search.png");
    const clearOwnerSearch = owner.page.getByRole("button", { name: "검색 지우기", exact: true });
    const ownerAllReportsResponse = watch(owner.page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === reportsPath && !url.searchParams.has("query") &&
        response.request().method() === "GET";
    }, { timeout: timeoutMs }));
    await clearOwnerSearch.click();
    const ownerAllReportsResult = await ownerAllReportsResponse;
    if (ownerAllReportsResult.error) throw ownerAllReportsResult.error;
    const ownerAllReports = (await ownerAllReportsResult.value.json()).reports;
    assert.deepEqual(ownerAllReports.map((report) => report.title).sort(), [otherReportTitle, reportTitle].sort());
    await owner.page.getByLabel("정렬", { exact: true }).selectOption("oldest");
    assert.deepEqual(
      await owner.page.locator(".bl-product__records .bl-product__record-copy strong").allTextContents(),
      [reportTitle, otherReportTitle],
      "Oldest-first sorting must use the server's real report timestamps.",
    );
    await owner.page.getByLabel("정렬", { exact: true }).selectOption("newest");
    assert.deepEqual(
      await owner.page.locator(".bl-product__records .bl-product__record-copy strong").allTextContents(),
      [otherReportTitle, reportTitle],
      "Newest-first sorting must use the server's real report timestamps.",
    );

    const reviewerSearchBox = reviewer.page.getByRole("searchbox", { name: "제보 검색" });
    const reviewerSearchResponse = watch(reviewer.page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === reportsPath && url.searchParams.get("query") === otherReportText;
    }, { timeout: timeoutMs }));
    await reviewerSearchBox.fill(otherReportText);
    const reviewerSearchResult = await reviewerSearchResponse;
    if (reviewerSearchResult.error) throw reviewerSearchResult.error;
    assert.equal(reviewerSearchResult.value.status(), 200);
    assert.deepEqual((await reviewerSearchResult.value.json()).reports.map((report) => report.id.toLowerCase()), [otherReportId.toLowerCase()]);
    await reviewer.page.getByRole("button", { name: new RegExp(otherReportTitle) }).click();
    await reviewer.page.getByText(otherReportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
    await capture(reviewer.page, "reviewer-authorized-private-search.png");

    const researcherSearchBox = page.getByRole("searchbox", { name: "제보 검색" });
    const researcherSearchResponse = watch(page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === reportsPath && url.searchParams.get("query") === otherReportText;
    }, { timeout: timeoutMs }));
    await researcherSearchBox.fill(otherReportText);
    const researcherSearchResult = await researcherSearchResponse;
    if (researcherSearchResult.error) throw researcherSearchResult.error;
    assert.equal(researcherSearchResult.value.status(), 200);
    assert.deepEqual((await researcherSearchResult.value.json()).reports, []);
    await page.getByRole("heading", { name: "검색 결과가 없습니다", exact: true }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    assert.equal(await researcherSearchBox.inputValue(), otherReportText);
    assert.equal(await page.getByRole("button", { name: "검색 지우기", exact: true }).isEnabled(), true);
    assert.equal(await page.getByText(otherReportTitle, { exact: true }).count(), 0);
    const clearResearcherResults = watch(page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === reportsPath && !url.searchParams.has("query") &&
        response.request().method() === "GET";
    }, { timeout: timeoutMs }));
    await page.getByRole("button", { name: "검색 지우기", exact: true }).click();
    const clearedResearcherResult = await clearResearcherResults;
    if (clearedResearcherResult.error) throw clearedResearcherResult.error;
    assert.equal(clearedResearcherResult.value.status(), 200);
    assert.equal(await researcherSearchBox.inputValue(), "");
    await page.getByRole("button", { name: new RegExp(reportTitle) }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    const recordedHttp = JSON.stringify(httpLog);
    assert.equal(recordedHttp.includes(reportText), false, "Private report text must not be copied into HTTP evidence.");
    assert.equal(recordedHttp.includes(otherReportText), false, "Other authors' private text must not be copied into HTTP evidence.");
    await capture(page, "researcher-other-author-search-empty.png");
    databaseAssertions.push({
      assertion: "owner and reviewer can search confidential report content; authors cannot see other authors' reports, details, files or history",
      passed: true,
      projectId,
      reportId,
      otherReportId,
      attachmentId,
      attachmentSha256,
    });
    currentPage = page;
  });

  await action("cross-origin and invalid-CSRF mutations are rejected", async () => {
    const wrongOrigin = await directApiRequest("/api/sync", {
      method: "POST",
      headers: {
        Origin: "https://attacker.invalid",
        Cookie: cookieHeader,
        "X-CSRF-Token": csrfCookie.value,
      },
    });
    assert.equal(wrongOrigin.status, 403, "A valid session and CSRF token must not bypass Origin validation.");
    const missingCsrf = await directApiRequest("/api/sync", {
      method: "POST",
      headers: { Cookie: cookieHeader },
    });
    assert.equal(missingCsrf.status, 403, "A same-origin mutation without a CSRF header must be rejected.");
    const invalidCsrf = await directApiRequest("/api/sync", {
      method: "POST",
      headers: { Cookie: cookieHeader, "X-CSRF-Token": "invalid-test-token" },
    });
    assert.equal(invalidCsrf.status, 403, "A same-origin mutation with an invalid CSRF token must be rejected.");
  });

  await action("expired challenges and consumed nonce replays are rejected", async () => {
    const sessionsBefore = await database.query("SELECT count(*)::integer AS count FROM auth_sessions");
    const expiredChallengeResponse = await directApiRequest("/api/auth/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { address: signerAccounts[3].address, chainId: ready.chainId },
    });
    assert.equal(expiredChallengeResponse.status, 200);
    const expiredChallenge = await expiredChallengeResponse.json();
    const expiredSignature = await signerAccounts[3].signMessage({ message: expiredChallenge.message });
    const expiredNonceHash = createHash("sha256").update(expiredChallenge.nonce).digest();
    const expiredRow = await database.query(
      "UPDATE auth_challenges SET expires_at = now() - interval '1 second' WHERE nonce_hash = $1 RETURNING nonce_hash",
      [expiredNonceHash],
    );
    assert.equal(expiredRow.rowCount, 1, "The isolated database must expire the exact issued challenge.");
    const expiredVerification = await directApiRequest("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { nonce: expiredChallenge.nonce, signature: expiredSignature },
    });
    assert.equal(expiredVerification.status, 401);
    const expiredState = await database.query(
      "SELECT consumed_at FROM auth_challenges WHERE nonce_hash = $1",
      [expiredNonceHash],
    );
    assert.equal(expiredState.rows[0].consumed_at, null);
    const sessionsAfterExpired = await database.query("SELECT count(*)::integer AS count FROM auth_sessions");
    assert.equal(sessionsAfterExpired.rows[0].count, sessionsBefore.rows[0].count);

    const replayChallengeResponse = await directApiRequest("/api/auth/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { address: signerAccounts[3].address, chainId: ready.chainId },
    });
    assert.equal(replayChallengeResponse.status, 200);
    const replayChallenge = await replayChallengeResponse.json();
    const replaySignature = await signerAccounts[3].signMessage({ message: replayChallenge.message });
    const verificationBody = { nonce: replayChallenge.nonce, signature: replaySignature };
    const firstVerification = await directApiRequest("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: verificationBody,
    });
    assert.equal(firstVerification.status, 200, "A fresh signed challenge must create one session.");
    const consumedNonceHash = createHash("sha256").update(replayChallenge.nonce).digest();
    const beforeReplay = await database.query("SELECT count(*)::integer AS count FROM auth_sessions");
    const replayVerification = await directApiRequest("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: verificationBody,
    });
    assert.equal(replayVerification.status, 401, "A consumed challenge must not create a second session.");
    const replayState = await database.query(
      "SELECT consumed_at FROM auth_challenges WHERE nonce_hash = $1",
      [consumedNonceHash],
    );
    assert.ok(replayState.rows[0].consumed_at);
    const afterReplay = await database.query("SELECT count(*)::integer AS count FROM auth_sessions");
    assert.equal(afterReplay.rows[0].count, beforeReplay.rows[0].count);
    assert.equal(beforeReplay.rows[0].count, sessionsBefore.rows[0].count + 1);
    databaseAssertions.push({
      assertion: "expired login challenge rejected and signed nonce consumed exactly once",
      passed: true,
    });
  });

  await action("browser restores its signed-in session after reload", async () => {
    const restored = watch(page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/auth/session" &&
      response.request().method() === "GET"
    ), { timeout: timeoutMs }));
    await page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
    const result = await restored;
    if (result.error) throw result.error;
    assert.equal(result.value.status(), 200);
    await page.getByText(reportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
    const activeSession = await database.query(
      "SELECT address, chain_id FROM auth_sessions WHERE token_hash = $1 AND expires_at > now()",
      [sessionHash],
    );
    assert.equal(activeSession.rowCount, 1);
    assert.equal(activeSession.rows[0].address.toLowerCase(), signerAccounts[3].address.toLowerCase());
    assert.equal(Number(activeSession.rows[0].chain_id), ready.chainId);
    databaseAssertions.push({ assertion: "browser session restoration matches the authenticated address and chain", passed: true });
    await capture(page, "session-restored-after-reload.png");
  });

  await action("account changes immediately hide prior private workspace data", async () => {
    const hidden = watch(page.waitForFunction(({ title, text }) => (
      !document.body.innerText.includes(title) && !document.body.innerText.includes(text)
    ), { title: reportTitle, text: reportText }, { timeout: timeoutMs }));
    await page.evaluate(() => window.__bountyLockTestWallet.selectAccount(4));
    const result = await hidden;
    if (result.error) throw result.error;
    await page.getByRole("heading", { name: "서버 challenge에 서명해 주세요" }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    assert.equal(await page.getByText(reportTitle, { exact: true }).count(), 0);
    assert.equal(await page.getByText(reportText, { exact: true }).count(), 0);
    await capture(page, "account-changed-private-data-cleared.png");
  });

  await action("wrong-chain changes immediately hide prior private workspace data", async () => {
    const restoredPrivateContent = watch(page.waitForFunction((text) => (
      document.body.innerText.includes(text)
    ), reportText, { timeout: timeoutMs }));
    await page.evaluate(() => window.__bountyLockTestWallet.selectAccount(3));
    const restoredResult = await restoredPrivateContent;
    if (restoredResult.error) throw restoredResult.error;
    const hidden = watch(page.waitForFunction(({ title, text }) => (
      !document.body.innerText.includes(title) && !document.body.innerText.includes(text)
    ), { title: reportTitle, text: reportText }, { timeout: timeoutMs }));
    await page.evaluate(() => window.__bountyLockTestWallet.setChain(1));
    const hiddenResult = await hidden;
    if (hiddenResult.error) throw hiddenResult.error;
    await page.getByRole("heading", { name: "프로젝트 체인으로 전환해 주세요" }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    assert.equal(await page.getByText(reportText, { exact: true }).count(), 0);
    await capture(page, "wrong-chain-private-data-cleared.png");
    const sessionRestored = watch(page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/auth/session" &&
      response.request().method() === "GET"
    ), { timeout: timeoutMs }));
    await page.evaluate((chainId) => window.__bountyLockTestWallet.setChain(chainId), ready.chainId);
    const sessionResult = await sessionRestored;
    if (sessionResult.error) throw sessionResult.error;
    assert.equal(sessionResult.value.status(), 200);
    await page.getByText(reportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
  });

  await action("logout revokes the server session and clears browser credentials", async () => {
    const hidden = watch(page.waitForFunction(({ title, text }) => (
      !document.body.innerText.includes(title) && !document.body.innerText.includes(text)
    ), { title: reportTitle, text: reportText }, { timeout: timeoutMs }));
    const logout = watch(page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/auth/logout" &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    await page.getByRole("button", { name: "로그아웃", exact: true }).click();
    const [hiddenResult, logoutResult] = await Promise.all([hidden, logout]);
    if (hiddenResult.error) throw hiddenResult.error;
    if (logoutResult.error) throw logoutResult.error;
    assert.equal(logoutResult.value.status(), 200);
    await page.getByRole("region", { name: "제보함" })
      .getByRole("button", { name: "지갑 연결", exact: true })
      .waitFor({ state: "visible", timeout: timeoutMs });
    const deletedSession = await database.query(
      "SELECT count(*)::integer AS count FROM auth_sessions WHERE token_hash = $1",
      [sessionHash],
    );
    assert.equal(deletedSession.rows[0].count, 0);
    const remainingCookies = await researcher.context.cookies(ready.origin);
    assert.equal(remainingCookies.some((cookie) => cookie.name === "bl_session"), false);
    assert.equal(remainingCookies.some((cookie) => cookie.name === "bl_csrf"), false);
    const staleSession = await directApiRequest("/api/auth/session", {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(staleSession.status, 401, "The revoked session must no longer authorize API reads.");
    databaseAssertions.push({ assertion: "logout deletes the session and revokes its cookie", passed: true });
    await capture(page, "logged-out-private-data-cleared.png");
  });

  await action("expired server sessions hide private data after reload", async () => {
    await authenticate(page, signerAccounts[3].address);
    await page.getByText(reportText, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
    const freshCookies = await researcher.context.cookies(ready.origin);
    const freshSession = freshCookies.find((cookie) => cookie.name === "bl_session");
    assert.ok(freshSession?.value);
    const freshSessionHash = createHash("sha256").update(freshSession.value).digest();
    const expiredSession = await database.query(
      "UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1 RETURNING token_hash",
      [freshSessionHash],
    );
    assert.equal(expiredSession.rowCount, 1);
    const hidden = watch(page.waitForFunction(({ title, text }) => (
      !document.body.innerText.includes(title) && !document.body.innerText.includes(text)
    ), { title: reportTitle, text: reportText }, { timeout: timeoutMs }));
    const expiredResponse = watch(page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/auth/session" &&
      response.request().method() === "GET"
    ), { timeout: timeoutMs }));
    await page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
    const [hiddenResult, responseResult] = await Promise.all([hidden, expiredResponse]);
    if (hiddenResult.error) throw hiddenResult.error;
    if (responseResult.error) throw responseResult.error;
    assert.equal(responseResult.value.status(), 401);
    await page.getByRole("heading", { name: "서버 challenge에 서명해 주세요" }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    const expiredRow = await database.query(
      "SELECT expires_at < now() AS expired FROM auth_sessions WHERE token_hash = $1",
      [freshSessionHash],
    );
    assert.equal(expiredRow.rows[0].expired, true);
    assert.equal(await page.getByText(reportText, { exact: true }).count(), 0);
    databaseAssertions.push({ assertion: "expired server session is refused and private content is cleared", passed: true });
    await capture(page, "expired-session-private-data-cleared.png");
  });
}

async function runFinance(ready) {
  const { researcher, projectId, reportId, reportTitle } = await runCore(ready);
  const chain = makeChain(ready);
  const publicClient = createPublicClient({ chain, transport: http(ready.rpcUrl) });
  const tokenAbi = [
    {
      type: "function",
      name: "balanceOf",
      stateMutability: "view",
      inputs: [{ name: "account", type: "address" }],
      outputs: [{ name: "balance", type: "uint256" }],
    },
    {
      type: "function",
      name: "decimals",
      stateMutability: "view",
      inputs: [],
      outputs: [{ name: "decimals", type: "uint8" }],
    },
    {
      type: "function",
      name: "approve",
      stateMutability: "nonpayable",
      inputs: [
        { name: "spender", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      outputs: [{ name: "success", type: "bool" }],
    },
  ];
  const owner = await newWalletPage(ready, 0);
  currentPage = owner.page;
  let assignedReviewers = [];
  await action("owner opens the project treasury in the authenticated workspace", async () => {
    await authenticate(owner.page, signerAccounts[0].address);
    const navigation = owner.page.getByRole("navigation", { name: "워크스페이스 탐색" });
    const settingsButton = navigation.getByRole("button", { name: "프로젝트 설정", exact: true });
    await settingsButton.click();
    const projectFacts = owner.page.locator(".bl-product__project-facts");
    await projectFacts.getByText(projectId, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
    const metadata = await database.query(
      "SELECT owner, reviewers FROM projects WHERE project_id = $1",
      [Buffer.from(projectId.slice(2), "hex")],
    );
    assert.equal(metadata.rowCount, 1);
    assert.equal(metadata.rows[0].owner.toLowerCase(), signerAccounts[0].address.toLowerCase());
    assignedReviewers = metadata.rows[0].reviewers;
    await projectFacts.locator(":scope > div").nth(1)
      .getByText(metadata.rows[0].owner, { exact: true })
      .waitFor({ state: "visible", timeout: timeoutMs });
    const reviewerRows = projectFacts.locator(".bl-product__reviewer-addresses li");
    assert.equal(await reviewerRows.count(), 3);
    for (let index = 0; index < metadata.rows[0].reviewers.length; index += 1) {
      await reviewerRows.nth(index).getByText(metadata.rows[0].reviewers[index], { exact: true }).waitFor({
        state: "visible",
        timeout: timeoutMs,
      });
    }
    await projectFacts.getByText("생성 시각", { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
    const fundsButton = navigation.getByRole("button", { name: "보상 및 자금", exact: true });
    await fundsButton.waitFor({ state: "visible", timeout: timeoutMs });
    await fundsButton.click();
    await owner.page.getByRole("heading", { name: "사용 가능 잔액과 보관 잔액" }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
  });

  const runtimeResponse = await fetch(`${ready.origin}/api/runtime-config`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  assert.equal(runtimeResponse.status, 200);
  const runtime = await runtimeResponse.json();
  const tokenDecimals = Number(await publicClient.readContract({
    address: ready.tokenAddress,
    abi: tokenAbi,
    functionName: "decimals",
  }));
  assert.equal(tokenDecimals, runtime.token.decimals);
  const symbol = runtime.token.symbol;
  const startingWalletBalance = await publicClient.readContract({
    address: ready.tokenAddress,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [signerAccounts[0].address],
  });
  const startingProject = await publicClient.readContract({
    address: ready.contractAddress,
    abi: bountyLockAbi,
    functionName: "getProject",
    args: [projectId],
  });
  assert.equal(startingProject.availableBalance, 0n);
  assert.equal(startingProject.reservedBalance, 0n);

  const cookies = await owner.context.cookies(ready.origin);
  const session = cookies.find((cookie) => cookie.name === "bl_session");
  assert.ok(session?.value);
  const projectApi = async () => {
    const response = await fetch(`${ready.origin}/api/projects/${projectId}`, {
      headers: { Cookie: `${session.name}=${session.value}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    assert.equal(response.status, 200);
    return (await response.json()).project;
  };
  const directAuthenticatedRequest = async (context, pathname, { method = "GET", body } = {}) => {
    const cookies = await context.cookies(ready.origin);
    const sessionCookie = cookies.find((cookie) => cookie.name === "bl_session");
    const csrfCookie = cookies.find((cookie) => cookie.name === "bl_csrf");
    assert.ok(sessionCookie?.value);
    assert.ok(csrfCookie?.value);
    const response = await fetch(new URL(pathname, ready.origin), {
      method,
      headers: {
        Origin: ready.origin,
        Cookie: `${sessionCookie.name}=${sessionCookie.value}; ${csrfCookie.name}=${csrfCookie.value}`,
        ...(method === "GET" ? {} : {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfCookie.value,
        }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    httpLog.push({
      type: "direct-response",
      method,
      path: new URL(pathname, ready.origin).pathname,
      status: response.status,
    });
    return response;
  };
  const reportApi = async (context, id) => {
    const response = await directAuthenticatedRequest(context, `/api/reports/${id}`);
    assert.equal(response.status, 200);
    return (await response.json()).report;
  };
  const reportHistory = async (context, id) => {
    const response = await directAuthenticatedRequest(context, `/api/reports/${id}/history`);
    assert.equal(response.status, 200);
    return (await response.json()).history;
  };
  const databaseReport = async (id) => {
    const result = await database.query(
      "SELECT status, agreed_amount::text, on_chain_amount::text, deadline::text, approvals, rejections FROM reports WHERE project_id = $1 AND report_id = $2",
      [Buffer.from(projectId.slice(2), "hex"), Buffer.from(id.slice(2), "hex")],
    );
    assert.equal(result.rowCount, 1);
    return result.rows[0];
  };
  const assertAppliedEvents = async (hash, names) => {
    const result = await database.query(
      "SELECT event_name, projection_status FROM chain_events WHERE tx_hash = $1 ORDER BY log_index",
      [hash.toLowerCase()],
    );
    assert.deepEqual(result.rows.map((row) => row.event_name), names);
    assert.ok(result.rows.every((row) => row.projection_status === "applied"));
  };
  const selectReport = async (page, title) => {
    const inbox = page.getByRole("navigation", { name: "워크스페이스 탐색" })
      .getByRole("button", { name: "제보함", exact: true });
    if (await inbox.getAttribute("aria-current") !== "page") await inbox.click();
    const reportRow = page.getByRole("button", { name: title });
    await reportRow.waitFor({ state: "visible", timeout: timeoutMs });
    await reportRow.click();
    await page.getByRole("heading", { name: title, exact: true }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
  };
  const deadlineInputValue = async (page) => {
    const latestBlock = await publicClient.getBlock();
    const earliestDeadline = latestBlock.timestamp + 600n;
    const deadline = ((earliestDeadline + 59n) / 60n) * 60n;
    const value = await page.evaluate((timestamp) => {
      const date = new Date(timestamp * 1000);
      const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
      return local.toISOString().slice(0, 16);
    }, Number(deadline));
    return { deadline, value };
  };
  const advancePastDeadline = async (deadline, extraSeconds = 60n) => {
    const latestBlock = await publicClient.getBlock();
    const seconds = deadline - latestBlock.timestamp + extraSeconds;
    if (seconds > 0n) {
      await jsonRpc(ready.rpcUrl, "evm_increaseTime", [Number(seconds)]);
      await jsonRpc(ready.rpcUrl, "evm_mine", []);
    }
    const minedBlock = await publicClient.getBlock();
    assert.ok(minedBlock.timestamp > deadline, "The isolated chain must be beyond the report deadline.");
    return minedBlock.timestamp;
  };
  const assertFinancialState = async ({ available, reserved, walletBalance, reloadUi = true }) => {
    const chainProject = await publicClient.readContract({
      address: ready.contractAddress,
      abi: bountyLockAbi,
      functionName: "getProject",
      args: [projectId],
    });
    const chainWalletBalance = await publicClient.readContract({
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [signerAccounts[0].address],
    });
    assert.equal(chainProject.availableBalance, available);
    assert.equal(chainProject.reservedBalance, reserved);
    assert.equal(chainWalletBalance, walletBalance);
    const apiProject = await projectApi();
    assert.equal(apiProject.availableBalance, available.toString());
    assert.equal(apiProject.reservedBalance, reserved.toString());
    const databaseProject = await database.query(
      "SELECT available_balance::text, reserved_balance::text FROM projects WHERE project_id = $1",
      [Buffer.from(projectId.slice(2), "hex")],
    );
    assert.equal(databaseProject.rowCount, 1);
    assert.equal(databaseProject.rows[0].available_balance, available.toString());
    assert.equal(databaseProject.rows[0].reserved_balance, reserved.toString());
    const formatAmount = (amount) => {
      const formatted = formatUnits(amount, tokenDecimals);
      return formatted.includes(".") ? formatted.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") : formatted;
    };
    const expectedUiValues = [`${formatAmount(available)} ${symbol}`, `${formatAmount(reserved)} ${symbol}`];
    if (reloadUi) {
      const restoredSession = watch(owner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/session" &&
        response.request().method() === "GET"
      ), { timeout: timeoutMs }));
      await owner.page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
      const restoredResult = await restoredSession;
      if (restoredResult.error) throw restoredResult.error;
      assert.equal(restoredResult.value.status(), 200);
      const fundsNavigation = owner.page.getByRole("navigation", { name: "워크스페이스 탐색" })
        .getByRole("button", { name: "보상 및 자금", exact: true });
      if (await fundsNavigation.getAttribute("aria-current") !== "page") await fundsNavigation.click();
      await owner.page.getByRole("heading", { name: "사용 가능 잔액과 보관 잔액" }).waitFor({
        state: "visible",
        timeout: timeoutMs,
      });
    }
    await owner.page.waitForFunction((expected) => (
      Array.from(document.querySelectorAll(".bl-product__financials dd"))
        .map((item) => item.textContent?.trim() ?? "")
        .join("\n") === expected.join("\n")
    ), expectedUiValues, { timeout: timeoutMs });
    assert.deepEqual(
      await owner.page.getByRole("definition").allTextContents(),
      expectedUiValues,
    );
    await owner.page.getByRole("group", { name: "지갑 토큰 잔액" })
      .getByText(`${formatAmount(walletBalance)} ${symbol}`, { exact: true })
      .waitFor({ state: "visible", timeout: timeoutMs });
    return { chainProject, apiProject, chainWalletBalance };
  };

  const depositAmountText = "0.123456789012345678";
  const depositAmount = parseUnits(depositAmountText, tokenDecimals);
  await action("rejects token amounts with excess precision before requests or wallet prompts", async () => {
    await assertFinancialState({ available: 0n, reserved: 0n, walletBalance: startingWalletBalance });
    const invalidAmount = `1.${"0".repeat(tokenDecimals)}1`;
    const depositPath = `/api/projects/${projectId}/transactions/deposit`;
    const preparedRequests = [];
    const walletRequests = [];
    const recordRequest = (request) => {
      if (new URL(request.url()).pathname === depositPath && request.method() === "POST") {
        preparedRequests.push(request);
      }
    };
    const recordWalletRequest = (request) => walletRequests.push(request);
    owner.page.on("request", recordRequest);
    walletEvents.on("transactionRequested", recordWalletRequest);
    try {
      await owner.page.getByRole("textbox", { name: `수량 (${symbol})`, exact: true }).fill(invalidAmount);
      await owner.page.getByRole("button", { name: "승인 후 프로젝트에 입금", exact: true }).click();
      await owner.page.getByText(`소수점 아래는 최대 ${tokenDecimals}자리까지 입력할 수 있습니다.`, { exact: true })
        .waitFor({ state: "visible", timeout: timeoutMs });
    } finally {
      owner.page.off("request", recordRequest);
      walletEvents.off("transactionRequested", recordWalletRequest);
    }
    assert.equal(preparedRequests.length, 0);
    assert.equal(walletRequests.length, 0);
    databaseAssertions.push({
      assertion: "token amounts with excess fractional precision are rejected before API preparation or wallet interaction",
      passed: true,
      configuredDecimals: tokenDecimals,
      rejectedAmount: invalidAmount,
      prepareRequests: preparedRequests.length,
      walletRequests: walletRequests.length,
    });
  });
  await action("owner approves and deposits an exact fractional token amount", async () => {
    await owner.page.getByRole("textbox", { name: `수량 (${symbol})`, exact: true }).fill(depositAmountText);
    const depositTransactions = [];
    let resolveDepositTransactions;
    const bothTransactionsSent = new Promise((resolve) => { resolveDepositTransactions = resolve; });
    const collectDepositTransaction = (transaction) => {
      depositTransactions.push(transaction);
      if (depositTransactions.length === 2) {
        walletEvents.off("transactionSent", collectDepositTransaction);
        resolveDepositTransactions(depositTransactions);
      }
    };
    walletEvents.on("transactionSent", collectDepositTransaction);
    const syncGate = gateRealApiResponse(owner.page, "**/api/sync");
    await syncGate.ready;
    const approvalSignatureGate = gateNextWalletTransaction(signerAccounts[0].address);
    const depositSignatureGate = gateNextWalletTransaction(signerAccounts[0].address);
    await owner.page.getByRole("button", { name: "승인 후 프로젝트에 입금", exact: true }).click();
    await bounded(approvalSignatureGate.started, timeoutMs, "ERC-20 approval signature request");
    const approvalSignatureStatus = "지갑 서명 요청 · 토큰 승인";
    await owner.page.waitForFunction((expected) => (
      document.querySelector(".bl-product__transaction-message [role=status]")?.textContent?.trim() === expected
    ), approvalSignatureStatus, { timeout: timeoutMs });
    const beforeApprovalHash = await owner.page.locator(".bl-product__transaction-steps li").allTextContents();
    assert.equal(beforeApprovalHash.some((step) => step.includes("토큰 승인 해시 수신 · 전파됨")), false);
    approvalSignatureGate.release();
    await bounded(depositSignatureGate.started, timeoutMs, "Project deposit signature request");
    const depositSignatureStatus = "지갑 서명 요청 · 프로젝트 입금";
    await owner.page.waitForFunction((expected) => (
      document.querySelector(".bl-product__transaction-message [role=status]")?.textContent?.trim() === expected
    ), depositSignatureStatus, { timeout: timeoutMs });
    const beforeDepositHash = await owner.page.locator(".bl-product__transaction-steps li").allTextContents();
    assert.ok(beforeDepositHash.some((step) => step.includes("토큰 승인 영수증 mined")));
    assert.equal(beforeDepositHash.some((step) => step.includes("프로젝트 입금 해시 수신 · 전파됨")), false);
    depositSignatureGate.release();
    const [approvalTransaction, depositTransaction] = await bounded(
      bothTransactionsSent,
      timeoutMs,
      "ERC-20 approval and project deposit wallet transactions",
    );
    assert.equal(approvalTransaction.to.toLowerCase(), ready.tokenAddress.toLowerCase());
    assert.equal(depositTransaction.to.toLowerCase(), ready.contractAddress.toLowerCase());
    const syncResult = await bounded(syncGate.reached, timeoutMs, "Project deposit projection sync response");
    assert.equal(syncResult.response.status(), 200);
    await owner.page.waitForFunction(() => (
      document.querySelector(".bl-product__transaction-message")?.textContent
        ?.includes("서버 프로젝션 동기화 중 · HTTP 요청 전송") === true
    ), null, { timeout: timeoutMs });
    const pendingDepositSteps = await owner.page.locator(".bl-product__transaction-steps li").allTextContents();
    const expectedDepositStages = [
      "지갑 서명 요청 · 토큰 승인",
      "토큰 승인 해시 수신 · 전파됨",
      "토큰 승인 영수증 mined ·",
      "지갑 서명 요청 · 프로젝트 입금",
      "프로젝트 입금 해시 수신 · 전파됨",
      "체인 영수증 mined ·",
      "서버 프로젝션 동기화 중 · HTTP 요청 전송",
    ];
    let previousStageIndex = -1;
    for (const stage of expectedDepositStages) {
      const nextStageIndex = pendingDepositSteps.findIndex((step, index) => index > previousStageIndex && step.includes(stage));
      assert.ok(nextStageIndex > previousStageIndex, `Transaction progress is missing or out of order: ${stage}; ${JSON.stringify(pendingDepositSteps)}`);
      previousStageIndex = nextStageIndex;
    }
    assert.equal(pendingDepositSteps.includes("서버 프로젝션 동기화 완료"), false);
    await syncGate.remove();
    const approvalReceipt = await publicClient.waitForTransactionReceipt({ hash: approvalTransaction.hash });
    const depositReceipt = await publicClient.waitForTransactionReceipt({ hash: depositTransaction.hash });
    assert.equal(approvalReceipt.status, "success");
    assert.equal(depositReceipt.status, "success");
    const state = await assertFinancialState({
      available: depositAmount,
      reserved: 0n,
      walletBalance: startingWalletBalance - depositAmount,
      reloadUi: false,
    });
    await owner.page.locator(".bl-product__transaction-steps")
      .getByText("서버 프로젝션 동기화 완료", { exact: true })
      .waitFor({ state: "visible", timeout: timeoutMs });
    const desktopScroll = await owner.page.evaluate(() => {
      const root = document.querySelector(".bl-product");
      const frame = document.querySelector(".bl-product__frame");
      const content = document.querySelector(".bl-product__content");
      const rootRect = root?.getBoundingClientRect();
      const frameRect = frame?.getBoundingClientRect();
      const scrollRegions = Array.from(document.querySelectorAll("main, main *"))
        .filter((element) => {
          const overflowY = getComputedStyle(element).overflowY;
          return ["auto", "scroll"].includes(overflowY) && element.scrollHeight > element.clientHeight + 1;
        })
        .map((element) => element.classList.contains("bl-product__content") ? ".bl-product__content" : element.tagName.toLowerCase());
      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        documentHeight: document.documentElement.scrollHeight,
        documentClientHeight: document.documentElement.clientHeight,
        windowScrollY: window.scrollY,
        rootHeight: rootRect?.height ?? null,
        frameBottom: frameRect?.bottom ?? null,
        contentOverflowY: content ? getComputedStyle(content).overflowY : null,
        scrollRegions,
      };
    });
    assert.equal(desktopScroll.viewportHeight, 900);
    assert.ok(
      desktopScroll.documentHeight <= desktopScroll.documentClientHeight + 1,
      `The deposit status banner must not extend the desktop document past 900px: ${JSON.stringify(desktopScroll)}`,
    );
    assert.equal(desktopScroll.windowScrollY, 0);
    assert.ok(Math.abs(desktopScroll.rootHeight - desktopScroll.viewportHeight) <= 1);
    assert.ok(Math.abs(desktopScroll.frameBottom - desktopScroll.viewportHeight) <= 1);
    assert.equal(desktopScroll.contentOverflowY, "auto");
    assert.ok(
      desktopScroll.scrollRegions.every((region) => region === ".bl-product__content"),
      `The deposit view must keep one main content scroll owner: ${JSON.stringify(desktopScroll.scrollRegions)}`,
    );
    visualAssertions.push({ kind: "desktop-scroll-ownership-with-deposit-banner", ...desktopScroll });
    databaseAssertions.push({
      assertion: "ERC-20 approval and project deposit match exact chain, API, database and UI balances",
      passed: true,
      projectId,
      amount: depositAmount.toString(),
      approvalTxHash: approvalTransaction.hash,
      depositTxHash: depositTransaction.hash,
      availableBalance: state.apiProject.availableBalance,
      ownerTokenBalance: state.chainWalletBalance.toString(),
    });
    await capture(owner.page, "owner-project-deposit-confirmed.png");

    assert.equal(startingWalletBalance, parseUnits("1000000", tokenDecimals));
    const expectedWalletBalance = `${formatUnits(startingWalletBalance - depositAmount, tokenDecimals)} ${symbol}`;
    const expectedAvailableBalance = `${formatUnits(depositAmount, tokenDecimals)} ${symbol}`;
    const expectedReservedBalance = `0 ${symbol}`;
    assert.equal(expectedWalletBalance, "999999.876543210987654322 BLT");
    assert.equal(expectedAvailableBalance, "0.123456789012345678 BLT");

    const longBalanceHeaderWidths = [];
    for (const width of [375, 768, 1280, 1586]) {
      await owner.page.setViewportSize({ width, height: 900 });
      await owner.page.waitForFunction((expectedWidth) => window.innerWidth === expectedWidth, width, {
        timeout: timeoutMs,
      });
      const header = await owner.page.evaluate(() => {
        const amountRows = Array.from(document.querySelectorAll(
          ".bl-product__project-balances--values > span:not(.bl-product__balance-divider)",
        ));
        const fields = [
          ["brand", document.querySelector(".bl-product__brand")],
          ["project", document.querySelector(".bl-product__project-picker select")],
          ["wallet", document.querySelector(".bl-product__balances > span")],
          ["available", amountRows[0]],
          ["reserved", amountRows[1]],
          ["account", document.querySelector(".bl-product__address")],
          ["logout", document.querySelector(".bl-product__account button")],
        ].map(([name, element]) => {
          if (!element) return { name, missing: true };
          const rect = element.getBoundingClientRect();
          const textElement = ["wallet", "available", "reserved"].includes(name)
            ? element.querySelector("strong")
            : null;
          const range = textElement ? document.createRange() : null;
          if (range) range.selectNodeContents(textElement);
          return {
            name,
            missing: false,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            textRects: range ? Array.from(range.getClientRects()).map((textRect) => ({
              left: textRect.left,
              right: textRect.right,
              top: textRect.top,
              bottom: textRect.bottom,
            })) : [],
          };
        });
        const topbar = document.querySelector(".bl-product__topbar");
        const topbarRect = topbar.getBoundingClientRect();
        const frameRect = document.querySelector(".bl-product__frame").getBoundingClientRect();
        const content = document.querySelector(".bl-product__content");
        const shellChromeBottom = Math.max(
          topbarRect.bottom,
          ...Array.from(document.querySelectorAll(".bl-product__recovery, .bl-product__transaction-message"))
            .filter((element) => element.getClientRects().length > 0)
            .map((element) => element.getBoundingClientRect().bottom),
        );
        const desktopScrollRegions = Array.from(document.querySelectorAll("main, main *"))
          .filter((element) => {
            const overflowY = getComputedStyle(element).overflowY;
            return ["auto", "scroll"].includes(overflowY) && element.scrollHeight > element.clientHeight + 1;
          })
          .map((element) => element.classList.contains("bl-product__content")
            ? ".bl-product__content"
            : element.tagName.toLowerCase());
        const balanceGroup = document.querySelector(".bl-product__balances");
        const projectBalanceGroup = document.querySelector(".bl-product__project-balances--values");
        const separators = Array.from(projectBalanceGroup.querySelectorAll(".bl-product__balance-divider"));
        return {
          width: window.innerWidth,
          height: window.innerHeight,
          documentWidth: document.documentElement.scrollWidth,
          documentHeight: document.documentElement.scrollHeight,
          documentClientHeight: document.documentElement.clientHeight,
          windowScrollY: window.scrollY,
          topbar: {
            left: topbarRect.left,
            right: topbarRect.right,
            bottom: topbarRect.bottom,
            clientWidth: topbar.clientWidth,
            scrollWidth: topbar.scrollWidth,
          },
          shellChromeBottom,
          frame: { top: frameRect.top, bottom: frameRect.bottom },
          contentOverflowY: getComputedStyle(content).overflowY,
          fields,
          amounts: {
            wallet: document.querySelector(".bl-product__balances > span strong")?.textContent?.trim() ?? null,
            available: amountRows[0]?.querySelector("strong")?.textContent?.trim() ?? null,
            reserved: amountRows[1]?.querySelector("strong")?.textContent?.trim() ?? null,
          },
          balanceGroupBorderWidth: getComputedStyle(balanceGroup).borderTopWidth,
          visibleProjectSeparators: separators.filter((element) => getComputedStyle(element).display !== "none").length,
          desktopScrollRegions,
        };
      });
      assert.equal(header.width, width);
      assert.equal(header.documentWidth, width, `Long financial values overflow the ${width}px viewport.`);
      assert.deepEqual(
        header.amounts,
        {
          wallet: expectedWalletBalance,
          available: expectedAvailableBalance,
          reserved: expectedReservedBalance,
        },
        `Exact financial strings changed at ${width}px.`,
      );
      assert.equal(header.fields.length, 7);
      for (const field of header.fields) {
        assert.equal(field.missing, false, `Missing ${field.name} control at ${width}px: ${JSON.stringify(header.fields)}`);
        assert.ok(field.width > 0 && field.height > 0, `${field.name} is not rendered at ${width}px.`);
        assert.ok(
          field.left >= -1 && field.right <= width + 1 && field.top >= -1 && field.bottom <= header.height + 1,
          `${field.name} escapes the ${width}px viewport: ${JSON.stringify(field)}`,
        );
        for (const rect of field.textRects) {
          assert.ok(
            rect.left >= -1 && rect.right <= width + 1 && rect.top >= -1 && rect.bottom <= header.height + 1,
            `${field.name} text is clipped at ${width}px: ${JSON.stringify(rect)}`,
          );
        }
      }
      assert.ok(
        header.topbar.scrollWidth <= header.topbar.clientWidth + 1,
        `Topbar content overflows at ${width}px: ${JSON.stringify(header.topbar)}`,
      );
      if (width > 1024) {
        assert.ok(Math.abs(header.frame.top - header.shellChromeBottom) <= 1);
        assert.ok(Math.abs(header.frame.bottom - header.height) <= 1);
        assert.ok(header.documentHeight <= header.documentClientHeight + 1);
        assert.equal(header.windowScrollY, 0);
        assert.equal(header.contentOverflowY, "auto");
        assert.ok(
          header.desktopScrollRegions.every((region) => region === ".bl-product__content"),
          `Only the main content may own desktop overflow: ${JSON.stringify(header.desktopScrollRegions)}`,
        );
      }
      if (width > 768) {
        assert.equal(header.balanceGroupBorderWidth, "1px");
        assert.equal(header.visibleProjectSeparators, 2, "Desktop balance values retain their joined separators.");
      }
      longBalanceHeaderWidths.push(header);
    }

    const projectSelect = owner.page.getByRole("combobox", { name: "프로젝트 선택", exact: true });
    assert.equal(await projectSelect.isEnabled(), true);
    await projectSelect.selectOption(projectId);
    assert.equal(await projectSelect.inputValue(), projectId);
    const refreshButton = owner.page.getByRole("button", { name: "지갑 잔액 새로고침", exact: true });
    assert.equal(await refreshButton.isEnabled(), true);
    const refreshResponse = watch(owner.page.waitForResponse((response) => (
      new URL(response.url()).origin === new URL(ready.rpcUrl).origin &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    await refreshButton.click();
    const refreshResult = await refreshResponse;
    if (refreshResult.error) throw refreshResult.error;
    assert.equal(refreshResult.value.status(), 200);
    await owner.page.waitForFunction((expected) => (
      document.querySelector(".bl-product__balances > span strong")?.textContent?.trim() === expected
    ), expectedWalletBalance, { timeout: timeoutMs });
    const logoutButton = owner.page.getByRole("button", { name: "로그아웃", exact: true });
    assert.equal(await logoutButton.isEnabled(), true);
    await logoutButton.focus();
    assert.equal(await logoutButton.evaluate((element) => element === document.activeElement && element.tabIndex >= 0), true);
    await logoutButton.evaluate((element) => element.blur());

    await owner.page.setViewportSize({ width: 1280, height: 900 });
    const navigation = owner.page.getByRole("navigation", { name: "워크스페이스 탐색" });
    for (const state of [
      { label: "제보함", file: "owner-long-balance-inbox-1280.png" },
      { label: "프로젝트 설정", file: "owner-long-balance-settings-1280.png" },
      { label: "보상 및 자금", file: "owner-long-balance-funds-1280.png" },
    ]) {
      const sectionButton = navigation.getByRole("button", { name: state.label, exact: true });
      await sectionButton.click();
      await owner.page.waitForFunction((label) => (
        document.querySelector(".bl-product__list-heading h1")?.textContent?.trim() === label &&
        document.querySelector(`.bl-product__nav-item[aria-current="page"] span`)?.textContent?.trim() === label
      ), state.label, { timeout: timeoutMs });
      await owner.page.waitForFunction((expected) => (
        document.querySelector(".bl-product__balances > span strong")?.textContent?.trim() === expected
      ), expectedWalletBalance, { timeout: timeoutMs });
      await capture(owner.page, state.file);
    }
    visualAssertions.push({
      kind: "exact-financial-header-overflow-and-usability",
      balances: {
        wallet: expectedWalletBalance,
        available: expectedAvailableBalance,
        reserved: expectedReservedBalance,
      },
      widths: longBalanceHeaderWidths,
      screenshots: [
        "owner-long-balance-inbox-1280.png",
        "owner-long-balance-settings-1280.png",
        "owner-long-balance-funds-1280.png",
      ],
      projectSelectorUsable: true,
      walletRefreshUsable: true,
      logoutKeyboardFocusable: true,
    });
  });

  const withdrawalAmountText = "0.023456789012345678";
  const withdrawalAmount = parseUnits(withdrawalAmountText, tokenDecimals);
  const walletBalanceAfterWithdrawal = startingWalletBalance - depositAmount + withdrawalAmount;
  await action("owner withdraws available funds without touching reserves", async () => {
    await owner.page.getByRole("textbox", { name: `수량 (${symbol})`, exact: true }).fill(withdrawalAmountText);
    const withdrawalSent = once(walletEvents, "transactionSent");
    const sync = watch(owner.page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/sync" &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    await owner.page.getByRole("button", { name: "사용 가능 금액 출금", exact: true }).click();
    const [withdrawalTransaction] = await bounded(
      withdrawalSent,
      timeoutMs,
      "Available-balance withdrawal wallet transaction",
    );
    assert.equal(withdrawalTransaction.to.toLowerCase(), ready.contractAddress.toLowerCase());
    const syncResult = await sync;
    if (syncResult.error) throw syncResult.error;
    assert.equal(syncResult.value.status(), 200);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: withdrawalTransaction.hash });
    assert.equal(receipt.status, "success");
    const expectedAvailable = depositAmount - withdrawalAmount;
    const state = await assertFinancialState({
      available: expectedAvailable,
      reserved: 0n,
      walletBalance: walletBalanceAfterWithdrawal,
    });
    databaseAssertions.push({
      assertion: "available withdrawal preserves reserves and reconciles exact wallet/project balances",
      passed: true,
      projectId,
      amount: withdrawalAmount.toString(),
      withdrawalTxHash: withdrawalTransaction.hash,
      availableBalance: state.apiProject.availableBalance,
      ownerTokenBalance: state.chainWalletBalance.toString(),
    });
    await capture(owner.page, "owner-project-withdrawal-confirmed.png");
  });

  const submitResearcherReport = async (title, text, screenshotName) => {
    currentPage = researcher.page;
    const composer = researcher.page.getByText("새 비공개 제보 작성", { exact: true });
    const isOpen = await composer.evaluate((summary) => Boolean(summary.parentElement?.open));
    if (!isOpen) await composer.click();
    await researcher.page.getByLabel("프로젝트 ID", { exact: true }).fill(projectId);
    await researcher.page.getByLabel("제보 제목", { exact: true }).fill(title);
    await researcher.page.getByRole("textbox", { name: "비공개 제보 내용", exact: true }).fill(text);
    const submission = watch(researcher.page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api/projects/${projectId}/reports` &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    await researcher.page.getByRole("button", { name: "비공개 제보 제출", exact: true }).click();
    const result = await submission;
    if (result.error) throw result.error;
    assert.equal(result.value.status(), 201);
    const body = await result.value.json();
    const id = body.report.id;
    const row = await database.query(
      "SELECT author, title, confidential_text, status FROM reports WHERE project_id = $1 AND report_id = $2",
      [Buffer.from(projectId.slice(2), "hex"), Buffer.from(id.slice(2), "hex")],
    );
    assert.equal(row.rowCount, 1);
    assert.equal(row.rows[0].author.toLowerCase(), signerAccounts[3].address.toLowerCase());
    assert.equal(row.rows[0].title, title);
    assert.equal(row.rows[0].confidential_text, text);
    assert.equal(row.rows[0].status, "submitted");
    await capture(researcher.page, screenshotName);
    return id;
  };

  let rejectedReportId;
  let unresolvedReportId;
  await action("researcher submits separate rejection and unresolved reports by known project ID", async () => {
    rejectedReportId = await submitResearcherReport(
      `Rejected report ${runId.slice(0, 8)}`,
      `Private rejection workflow ${runId}.`,
      "researcher-rejection-report-submitted.png",
    );
    unresolvedReportId = await submitResearcherReport(
      `Unresolved report ${runId.slice(0, 8)}`,
      `Private unresolved reserve workflow ${runId}.`,
      "researcher-unresolved-report-submitted.png",
    );
    databaseAssertions.push({
      assertion: "researcher submits distinct private reports through the authenticated UI using the known project ID",
      passed: true,
      projectId,
      rejectedReportId,
      unresolvedReportId,
    });
  });

  const acceptReportThroughUi = async (title, reportIdForTitle, amountText, { recoverKnownHash = false } = {}) => {
    currentPage = owner.page;
    await selectReport(owner.page, title);
    const amount = parseUnits(amountText, tokenDecimals);
    const amountInput = owner.page.getByRole("textbox", { name: `보상 수량 (${symbol})`, exact: true });
    await amountInput.fill(amountText);
    const { deadline, value: deadlineValue } = await deadlineInputValue(owner.page);
    await owner.page.getByRole("textbox", { name: "검토 목표 시각 (브라우저 현지 시각)", exact: true }).fill(deadlineValue);
    assert.ok(reportIdForTitle);
    const acceptPath = `/api/reports/${reportIdForTitle}/transactions/accept`;
    const prepared = watch(owner.page.waitForResponse((response) => (
      new URL(response.url()).pathname === acceptPath &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    const transactionSent = once(walletEvents, "transactionSent");
    const syncCompleted = recoverKnownHash
      ? null
      : watch(owner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/sync" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
    let syncFailed;
    let routeHandler;
    let abortedSync = false;
    if (recoverKnownHash) {
      syncFailed = watch(owner.page.waitForEvent("requestfailed", {
        predicate: (request) => (
          new URL(request.url()).pathname === "/api/sync" &&
          request.method() === "POST"
        ),
        timeout: timeoutMs,
      }));
      routeHandler = async (route) => {
        if (!abortedSync) {
          abortedSync = true;
          await route.abort("failed");
        } else {
          await route.continue();
        }
      };
      await owner.page.route("**/api/sync", routeHandler);
    }

    try {
      await owner.page.getByRole("button", { name: "보상 합의 후 예치", exact: true }).click();
      const [preparedResult, [transaction]] = await Promise.all([
        prepared,
        bounded(transactionSent, timeoutMs, "Report acceptance wallet transaction"),
      ]);
      if (preparedResult.error) throw preparedResult.error;
      assert.equal(preparedResult.value.status(), 200);
      assert.equal(transaction.to.toLowerCase(), ready.contractAddress.toLowerCase());
      assert.equal(transaction.address.toLowerCase(), signerAccounts[0].address.toLowerCase());
      const receipt = await publicClient.waitForTransactionReceipt({ hash: transaction.hash });
      assert.equal(receipt.status, "success");
      const acceptanceEvent = parseEventLogs({ abi: bountyLockAbi, logs: receipt.logs, strict: false })
        .find((event) => event.eventName === "ReportAccepted");
      assert.ok(acceptanceEvent, "The escrow receipt must contain ReportAccepted.");
      assert.equal(acceptanceEvent.args.projectId.toLowerCase(), projectId.toLowerCase());
      assert.equal(acceptanceEvent.args.reportId.toLowerCase(), reportIdForTitle.toLowerCase());
      assert.equal(acceptanceEvent.args.researcher.toLowerCase(), signerAccounts[3].address.toLowerCase());
      assert.equal(acceptanceEvent.args.amount, amount);
      assert.equal(acceptanceEvent.args.deadline, deadline);

      if (recoverKnownHash) {
        const failedResult = await syncFailed;
        if (failedResult.error) throw failedResult.error;
        assert.equal(failedResult.value.method(), "POST");
        assert.equal(new URL(failedResult.value.url()).pathname, "/api/sync");
        assert.equal(abortedSync, true);
        const pendingRecovery = await owner.page.evaluate(() => (
          Object.entries(localStorage)
            .filter(([key]) => key.startsWith("bl-transaction-recovery:"))
            .map(([key, value]) => ({ key, recovery: JSON.parse(value) }))
        ));
        assert.equal(pendingRecovery.length, 1);
        assert.equal(pendingRecovery[0].recovery.hash.toLowerCase(), transaction.hash.toLowerCase());
        const chainProject = await publicClient.readContract({
          address: ready.contractAddress,
          abi: bountyLockAbi,
          functionName: "getProject",
          args: [projectId],
        });
        assert.equal(chainProject.availableBalance, depositAmount - withdrawalAmount - amount);
        assert.equal(chainProject.reservedBalance, amount);
        const unprojectedReport = await databaseReport(reportIdForTitle);
        assert.equal(unprojectedReport.status, "submitted");
        assert.equal(unprojectedReport.agreed_amount, null);
        const staleProject = await directAuthenticatedRequest(owner.context, `/api/projects/${projectId}`);
        assert.equal(staleProject.status, 503, "The API must refuse projected project reads while its sync cursor is behind the mined acceptance.");
        await capture(owner.page, "owner-acceptance-awaiting-known-hash-recovery.png");

        await owner.page.getByRole("navigation", { name: "워크스페이스 탐색" })
          .getByRole("button", { name: "보상 및 자금", exact: true })
          .click();
        const depositButton = owner.page.getByRole("button", { name: "승인 후 프로젝트에 입금", exact: true });
        const withdrawalButton = owner.page.getByRole("button", { name: "사용 가능 금액 출금", exact: true });
        const recoveryButton = owner.page.getByRole("button", { name: "거래 결과 복구", exact: true });
        await depositButton.waitFor({ state: "visible", timeout: timeoutMs });
        await recoveryButton.waitFor({ state: "visible", timeout: timeoutMs });
        assert.equal(await depositButton.isDisabled(), true);
        assert.equal(await withdrawalButton.isDisabled(), true);
        assert.equal(await recoveryButton.isEnabled(), true, "The saved-hash recovery action must remain available.");
        const primaryRecoveryCopy = await owner.page.locator('[aria-label="미확인 거래 복구"]').innerText();
        assert.match(
          primaryRecoveryCopy,
          /저장된 거래 해시의 결과와 서버 반영 상태만 확인하며 새 서명이나 거래를 요청하지 않습니다\./,
        );

        const transactionsBeforeRecovery = transactionHashes.length;
        await owner.page.unroute("**/api/sync", routeHandler);
        routeHandler = null;
        const recoveredSync = watch(owner.page.waitForResponse((response) => (
          new URL(response.url()).pathname === "/api/sync" &&
          response.request().method() === "POST"
        ), { timeout: timeoutMs }));
        await owner.page.getByRole("button", { name: "거래 결과 복구", exact: true }).click();
        const recoveredResult = await recoveredSync;
        if (recoveredResult.error) throw recoveredResult.error;
        assert.equal(recoveredResult.value.status(), 200);
        assert.equal(transactionHashes.length, transactionsBeforeRecovery, "Recovery must not submit another wallet transaction.");
        const remainingRecoveries = await owner.page.evaluate(() => (
          Object.keys(localStorage).filter((key) => key.startsWith("bl-transaction-recovery:"))
        ));
        assert.deepEqual(remainingRecoveries, []);
        await owner.page.getByRole("button", { name: "거래 결과 복구", exact: true }).waitFor({
          state: "detached",
          timeout: timeoutMs,
        });
        assert.equal(await depositButton.isEnabled(), true);
        assert.equal(await withdrawalButton.isEnabled(), true);
      } else {
        const syncResult = await syncCompleted;
        if (syncResult.error) throw syncResult.error;
        assert.equal(syncResult.value.status(), 200);
      }

      const chainReport = await publicClient.readContract({
        address: ready.contractAddress,
        abi: bountyLockAbi,
        functionName: "getReport",
        args: [projectId, reportIdForTitle],
      });
      assert.equal(chainReport.status, 1);
      assert.equal(chainReport.amount, amount);
      assert.equal(chainReport.deadline, deadline);
      const row = await databaseReport(reportIdForTitle);
      assert.equal(row.status, "pending");
      assert.equal(row.agreed_amount, amount.toString());
      assert.equal(row.on_chain_amount, amount.toString());
      assert.equal(row.deadline, deadline.toString());
      assert.equal(row.approvals, 0);
      assert.equal(row.rejections, 0);
      const apiReport = await reportApi(owner.context, reportIdForTitle);
      assert.equal(apiReport.status, "pending");
      assert.equal(apiReport.agreedAmount, amount.toString());
      assert.equal(apiReport.deadline, deadline.toString());
      const intent = await database.query(
        "SELECT agreed_amount::text, deadline::text, consumed_at FROM acceptance_intents WHERE project_id = $1 AND report_id = $2 ORDER BY created_at",
        [Buffer.from(projectId.slice(2), "hex"), Buffer.from(reportIdForTitle.slice(2), "hex")],
      );
      assert.equal(intent.rowCount, 1);
      assert.equal(intent.rows[0].agreed_amount, amount.toString());
      assert.equal(intent.rows[0].deadline, deadline.toString());
      assert.ok(intent.rows[0].consumed_at);
      await assertAppliedEvents(transaction.hash, ["ReportAccepted"]);
      return { amount, deadline, transaction, receipt, reportId: reportIdForTitle };
    } finally {
      if (routeHandler) await owner.page.unroute("**/api/sync", routeHandler).catch(() => {});
    }
  };

  let paidAcceptance;
  await action("owner accepts and reserves the report with saved-hash recovery after sync failure", async () => {
    const acceptance = await acceptReportThroughUi(reportTitle, reportId, "0.04", { recoverKnownHash: true });
    paidAcceptance = acceptance;
    const duplicate = await directAuthenticatedRequest(
      owner.context,
      `/api/reports/${reportId}/transactions/accept`,
      {
        method: "POST",
        body: {
          amount: acceptance.amount.toString(),
          deadline: acceptance.deadline.toString(),
        },
      },
    );
    assert.equal(duplicate.status, 409, "A report cannot be accepted or reserved twice.");
    const intentCount = await database.query(
      "SELECT count(*)::integer AS count FROM acceptance_intents WHERE project_id = $1 AND report_id = $2",
      [Buffer.from(projectId.slice(2), "hex"), Buffer.from(reportId.slice(2), "hex")],
    );
    assert.equal(intentCount.rows[0].count, 1);
    const expectedAvailable = depositAmount - withdrawalAmount - acceptance.amount;
    await assertFinancialState({ available: expectedAvailable, reserved: acceptance.amount, walletBalance: walletBalanceAfterWithdrawal });
    databaseAssertions.push({
      assertion: "owner acceptance reserves the exact amount once; failed sync recovers the saved mined hash without another transaction",
      passed: true,
      projectId,
      reportId,
      amount: acceptance.amount.toString(),
      deadline: acceptance.deadline.toString(),
      acceptanceTxHash: acceptance.transaction.hash,
      duplicateAcceptanceStatus: duplicate.status,
      availableBalance: expectedAvailable.toString(),
      reservedBalance: acceptance.amount.toString(),
    });
    await capture(owner.page, "owner-report-accepted-and-reserved.png");
  });

  await verifyUnavailableHistory(ready, {
    reportId,
    reportTitle,
    fallbackTitle: `Unresolved report ${runId.slice(0, 8)}`,
    expectedEvents: ["ReportAccepted"],
    selectReport,
  });
  const paidAmount = paidAcceptance.amount;
  const paidDeadline = paidAcceptance.deadline;
  let reviewer1;
  let reviewer2;

  const castVoteThroughUi = async (reviewer, accountIndex, title, id, approved, expectedStatus, approvals, rejections) => {
    currentPage = reviewer.page;
    const restoredSession = watch(reviewer.page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/auth/session" &&
      response.request().method() === "GET"
    ), { timeout: timeoutMs }));
    const projectsLoaded = watch(reviewer.page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/projects" &&
      response.request().method() === "GET"
    ), { timeout: timeoutMs }));
    await reviewer.page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
    const [restoredResult, projectsResult] = await Promise.all([restoredSession, projectsLoaded]);
    if (restoredResult.error) throw restoredResult.error;
    if (projectsResult.error) throw projectsResult.error;
    assert.equal(restoredResult.value.status(), 200);
    if (projectsResult.value.status() !== 200) {
      throw new Error(`Restored workspace project load failed: ${projectsResult.value.status()} ${await projectsResult.value.text()}`);
    }
    await selectReport(reviewer.page, title);
    await reviewer.page.getByText("목표 시각 이후에도 투표 가능", { exact: false }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    const buttonName = approved ? "승인 투표" : "반려 투표";
    await reviewer.page.getByRole("button", { name: buttonName, exact: true }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    const walletBalance = await publicClient.readContract({
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [signerAccounts[accountIndex].address],
    });
    const formattedWalletBalance = formatUnits(walletBalance, tokenDecimals)
      .replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
    await reviewer.page.getByRole("group", { name: "지갑 토큰 잔액" })
      .getByText(`${formattedWalletBalance} ${symbol}`, { exact: true })
      .waitFor({ state: "visible", timeout: timeoutMs });
    if (id === reportId && accountIndex === 1) {
      const reviewerCells = reviewer.page.getByRole("group", { name: "지정 검토자 3명" });
      const cells = reviewerCells.locator("article");
      assert.equal(await cells.count(), 3);
      for (let index = 0; index < assignedReviewers.length; index += 1) {
        await cells.nth(index).getByText(assignedReviewers[index], { exact: true }).waitFor({
          state: "visible",
          timeout: timeoutMs,
        });
        await cells.nth(index).getByText("아직 투표하지 않음", { exact: true }).waitFor({
          state: "visible",
          timeout: timeoutMs,
        });
      }
      const untrustedVote = reviewer.page.locator(
        '.bl-product__report-history li[data-projection-status="quarantined"]',
      );
      await untrustedVote.waitFor({ state: "visible", timeout: timeoutMs });
      assert.match(await untrustedVote.innerText(), /검증되지 않은 체인 감사 기록/);
      assert.match(await untrustedVote.innerText(), /VoteCast 이벤트/);
      assert.equal(await reviewer.page.getByRole("button", { name: buttonName, exact: true }).isEnabled(), true);
    }
    const votePath = `/api/reports/${id}/transactions/vote`;
    const prepared = watch(reviewer.page.waitForResponse((response) => (
      new URL(response.url()).pathname === votePath &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    const sync = watch(reviewer.page.waitForResponse((response) => (
      new URL(response.url()).pathname === "/api/sync" &&
      response.request().method() === "POST"
    ), { timeout: timeoutMs }));
    const sent = once(walletEvents, "transactionSent");
    await reviewer.page.getByRole("button", { name: buttonName, exact: true }).click();
    const [preparedResult, syncResult, [transaction]] = await Promise.all([
      prepared,
      sync,
      bounded(sent, timeoutMs, "Reviewer vote wallet transaction"),
    ]);
    if (preparedResult.error) throw preparedResult.error;
    if (syncResult.error) throw syncResult.error;
    assert.equal(preparedResult.value.status(), 200);
    assert.equal(syncResult.value.status(), 200);
    assert.equal(transaction.address.toLowerCase(), signerAccounts[accountIndex].address.toLowerCase());
    assert.equal(transaction.to.toLowerCase(), ready.contractAddress.toLowerCase());
    const receipt = await publicClient.waitForTransactionReceipt({ hash: transaction.hash });
    assert.equal(receipt.status, "success");
    const receiptEvents = parseEventLogs({ abi: bountyLockAbi, logs: receipt.logs, strict: false });
    const voteEvent = receiptEvents.find((event) => event.eventName === "VoteCast");
    assert.ok(voteEvent, "The reviewer receipt must contain VoteCast.");
    assert.equal(voteEvent.args.reportId.toLowerCase(), id.toLowerCase());
    assert.equal(voteEvent.args.reviewer.toLowerCase(), signerAccounts[accountIndex].address.toLowerCase());
    assert.equal(voteEvent.args.approved, approved);
    assert.deepEqual(receiptEvents.map((event) => event.eventName), expectedStatus === "pending"
      ? ["VoteCast"]
      : ["VoteCast", "ReportSettled"]);
    await assertAppliedEvents(transaction.hash, receiptEvents.map((event) => event.eventName));

    const chainReport = await publicClient.readContract({
      address: ready.contractAddress,
      abi: bountyLockAbi,
      functionName: "getReport",
      args: [projectId, id],
    });
    assert.equal(chainReport.status, expectedStatus === "pending" ? 1 : expectedStatus === "paid" ? 2 : 3);
    assert.equal(chainReport.approvals, approvals);
    assert.equal(chainReport.rejections, rejections);
    const databaseState = await databaseReport(id);
    assert.equal(databaseState.status, expectedStatus);
    assert.equal(databaseState.approvals, approvals);
    assert.equal(databaseState.rejections, rejections);
    const apiState = await reportApi(researcher.context, id);
    assert.equal(apiState.status, expectedStatus);
    assert.equal(apiState.approvals, approvals);
    assert.equal(apiState.rejections, rejections);
    const voteRows = await database.query(
      "SELECT reviewer, approved, tx_hash FROM report_votes WHERE project_id = $1 AND report_id = $2 ORDER BY reviewer",
      [Buffer.from(projectId.slice(2), "hex"), Buffer.from(id.slice(2), "hex")],
    );
    assert.equal(voteRows.rowCount, approvals + rejections);
    assert.ok(voteRows.rows.some((row) => (
      row.reviewer.toLowerCase() === signerAccounts[accountIndex].address.toLowerCase() &&
      row.approved === approved &&
      row.tx_hash.toLowerCase() === transaction.hash.toLowerCase()
    )));
    const chainVote = await publicClient.readContract({
      address: ready.contractAddress,
      abi: bountyLockAbi,
      functionName: "getVote",
      args: [projectId, id, signerAccounts[accountIndex].address],
    });
    assert.equal(chainVote, approved ? 1 : 2);
    await reviewer.page.waitForFunction(({ status, approvals, rejections }) => {
      const detail = document.querySelector(".bl-product__report-sheet");
      if (!detail) return false;
      const review = detail.querySelector('[aria-label="검토 진행 상황"]');
      const buttons = Array.from(detail.querySelectorAll("button"))
        .filter((button) => ["승인 투표", "반려 투표"].includes(button.textContent?.trim() ?? ""));
      if (status === "pending") {
        return review?.textContent?.includes(`승인 ${approvals} / 반려 ${rejections}`) && buttons.length === 0;
      }
      return !review && buttons.length === 0;
    }, { status: expectedStatus, approvals, rejections }, { timeout: timeoutMs });
    if (id === reportId && accountIndex === 1) {
      await reviewer.page.getByRole("group", { name: "지정 검토자 3명" })
        .getByText("승인", { exact: true })
        .waitFor({ state: "visible", timeout: timeoutMs });
    }
    const history = await reportHistory(researcher.context, id);
    const appliedHistory = history.filter((entry) => entry.projectionStatus === "applied");
    if (expectedStatus === "pending") {
      assert.deepEqual(appliedHistory.map((entry) => entry.event), ["ReportAccepted", "VoteCast"]);
    }
    if (id === reportId) {
      assert.equal(history.filter((entry) => entry.projectionStatus === "quarantined").length, 1);
    }
    return { transaction, receipt, receiptEvents, history };
  };

  await action("assigned reviewers cast one late approval each and settle the reserve as payment", async () => {
    const deadlinePassedAt = await advancePastDeadline(paidDeadline);
    const researcherBalanceBefore = await publicClient.readContract({
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [signerAccounts[3].address],
    });
    reviewer1 = await newWalletPage(ready, 1);
    reviewer2 = await newWalletPage(ready, 2);
    currentPage = reviewer1.page;
    await authenticate(reviewer1.page, signerAccounts[1].address);
    const auditBlock = await publicClient.getBlock();
    const untrustedVoteHash = `0x${createHash("sha256").update(`${runId}:quarantined-vote`).digest("hex")}`;
    assert.ok(assignedReviewers.some((reviewer) => reviewer.toLowerCase() === signerAccounts[1].address.toLowerCase()));
    await database.query(
      `INSERT INTO chain_events
        (chain_id, contract_address, tx_hash, log_index, block_number, block_hash, event_name, payload, projection_status, projection_error)
       VALUES ($1, $2, $3, $4, $5, $6, 'VoteCast', $7::jsonb, 'quarantined', 'synthetic UI trust-state fixture')`,
      [
        ready.chainId,
        ready.contractAddress.toLowerCase(),
        untrustedVoteHash,
        900_000,
        auditBlock.number,
        auditBlock.hash.toLowerCase(),
        JSON.stringify({
          projectId: projectId.toLowerCase(),
          reportId: reportId.toLowerCase(),
          reviewer: signerAccounts[1].address.toLowerCase(),
          approved: true,
        }),
      ],
    );
    const auditApiHistory = await reportHistory(reviewer1.context, reportId);
    assert.deepEqual(
      auditApiHistory.filter((entry) => entry.projectionStatus === "quarantined").map((entry) => entry.txHash),
      [untrustedVoteHash],
      "The history API must expose projection status while retaining quarantined audit rows.",
    );
    const firstApproval = await castVoteThroughUi(reviewer1, 1, reportTitle, reportId, true, "pending", 1, 0);
    const voteButtonsRemaining = await reviewer1.page.getByRole("button", { name: "승인 투표", exact: true }).count();
    assert.equal(voteButtonsRemaining, 0, "A reviewer who voted cannot submit another UI vote.");
    const duplicateVote = await directAuthenticatedRequest(
      reviewer1.context,
      `/api/reports/${reportId}/transactions/vote`,
      { method: "POST", body: { approved: false } },
    );
    assert.equal(duplicateVote.status, 409, "The same reviewer cannot cast a second vote.");
    assert.equal(transactionHashes.includes(firstApproval.transaction.hash), true);
    const firstVoteCount = await database.query(
      "SELECT count(*)::integer AS count FROM report_votes WHERE project_id = $1 AND report_id = $2",
      [Buffer.from(projectId.slice(2), "hex"), Buffer.from(reportId.slice(2), "hex")],
    );
    assert.equal(firstVoteCount.rows[0].count, 1);

    currentPage = reviewer2.page;
    await authenticate(reviewer2.page, signerAccounts[2].address);
    const secondApproval = await castVoteThroughUi(reviewer2, 2, reportTitle, reportId, true, "paid", 2, 0);
    const finalHistory = await reportHistory(researcher.context, reportId);
    const finalAppliedHistory = finalHistory.filter((entry) => entry.projectionStatus === "applied");
    assert.deepEqual(finalAppliedHistory.map((entry) => entry.event), [
      "ReportAccepted",
      "VoteCast",
      "VoteCast",
      "ReportSettled",
    ]);
    assert.equal(finalHistory.filter((entry) => entry.projectionStatus === "quarantined").length, 1);
    const researcherBalanceAfter = await publicClient.readContract({
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [signerAccounts[3].address],
    });
    assert.equal(researcherBalanceAfter - researcherBalanceBefore, paidAmount);
    const projectAvailable = depositAmount - withdrawalAmount - paidAmount;
    await assertFinancialState({
      available: projectAvailable,
      reserved: 0n,
      walletBalance: walletBalanceAfterWithdrawal,
    });
    databaseAssertions.push({
      assertion: "late assigned votes are once-only; two approvals pay the researcher and reconcile chain, PostgreSQL, API history and treasury",
      passed: true,
      projectId,
      reportId,
      amount: paidAmount.toString(),
      deadline: paidDeadline.toString(),
      deadlinePassedAt: deadlinePassedAt.toString(),
      acceptanceTxHash: paidAcceptance.transaction.hash,
      approvalTxHashes: [firstApproval.transaction.hash, secondApproval.transaction.hash],
      duplicateVoteStatus: duplicateVote.status,
      reportHistory: finalAppliedHistory.map((entry) => entry.event),
      researcherTokenBalance: researcherBalanceAfter.toString(),
      availableBalance: projectAvailable.toString(),
      reservedBalance: "0",
    });
    await capture(reviewer2.page, "reviewer-two-late-approval-settled-report.png");
  });

  let rejectedAcceptance;
  await action("owner reserves the second report for a two-reviewer rejection", async () => {
    rejectedAcceptance = await acceptReportThroughUi(`Rejected report ${runId.slice(0, 8)}`, rejectedReportId, "0.03");
    const expectedAvailable = depositAmount - withdrawalAmount - paidAmount - rejectedAcceptance.amount;
    await assertFinancialState({
      available: expectedAvailable,
      reserved: rejectedAcceptance.amount,
      walletBalance: walletBalanceAfterWithdrawal,
    });
    databaseAssertions.push({
      assertion: "owner acceptance prepares and reserves the exact rejection-report reward",
      passed: true,
      projectId,
      reportId: rejectedReportId,
      amount: rejectedAcceptance.amount.toString(),
      deadline: rejectedAcceptance.deadline.toString(),
      acceptanceTxHash: rejectedAcceptance.transaction.hash,
      availableBalance: expectedAvailable.toString(),
      reservedBalance: rejectedAcceptance.amount.toString(),
    });
    await capture(owner.page, "owner-rejection-report-reserved.png");
  });

  await action("two late rejection votes release the reserve back to available funds", async () => {
    const deadlinePassedAt = await advancePastDeadline(rejectedAcceptance.deadline);
    const rejectedTitle = `Rejected report ${runId.slice(0, 8)}`;
    const beforeRejectionBalance = await publicClient.readContract({
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [signerAccounts[3].address],
    });
    const firstRejection = await castVoteThroughUi(reviewer1, 1, rejectedTitle, rejectedReportId, false, "pending", 0, 1);
    const duplicateVote = await directAuthenticatedRequest(
      reviewer1.context,
      `/api/reports/${rejectedReportId}/transactions/vote`,
      { method: "POST", body: { approved: true } },
    );
    assert.equal(duplicateVote.status, 409);
    assert.equal(await reviewer1.page.getByRole("button", { name: "반려 투표", exact: true }).count(), 0);
    const secondRejection = await castVoteThroughUi(reviewer2, 2, rejectedTitle, rejectedReportId, false, "rejected", 0, 2);
    const finalHistory = await reportHistory(researcher.context, rejectedReportId);
    assert.deepEqual(finalHistory.map((entry) => entry.event), [
      "ReportAccepted",
      "VoteCast",
      "VoteCast",
      "ReportSettled",
    ]);
    const afterRejectionBalance = await publicClient.readContract({
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [signerAccounts[3].address],
    });
    assert.equal(afterRejectionBalance, beforeRejectionBalance, "Rejection returns the reserve to the project, not the researcher.");
    const expectedAvailable = depositAmount - withdrawalAmount - paidAmount;
    await assertFinancialState({
      available: expectedAvailable,
      reserved: 0n,
      walletBalance: walletBalanceAfterWithdrawal,
    });
    databaseAssertions.push({
      assertion: "two late, once-only rejections release the exact reserve to available funds without paying the researcher",
      passed: true,
      projectId,
      reportId: rejectedReportId,
      amount: rejectedAcceptance.amount.toString(),
      deadline: rejectedAcceptance.deadline.toString(),
      deadlinePassedAt: deadlinePassedAt.toString(),
      acceptanceTxHash: rejectedAcceptance.transaction.hash,
      rejectionTxHashes: [firstRejection.transaction.hash, secondRejection.transaction.hash],
      duplicateVoteStatus: duplicateVote.status,
      reportHistory: finalHistory.map((entry) => entry.event),
      availableBalance: expectedAvailable.toString(),
      reservedBalance: "0",
      researcherTokenBalance: afterRejectionBalance.toString(),
    });
    currentPage = reviewer2.page;
    await capture(reviewer2.page, "reviewer-two-late-rejection-released-reserve.png");
  });

  let unresolvedAcceptance;
  await action("an unresolved report keeps its reserve after a year and an explicit synchronization", async () => {
    const unresolvedTitle = `Unresolved report ${runId.slice(0, 8)}`;
    unresolvedAcceptance = await acceptReportThroughUi(unresolvedTitle, unresolvedReportId, "0.02");
    const availableBeforeUnresolved = depositAmount - withdrawalAmount - paidAmount;
    const expectedAvailable = availableBeforeUnresolved - unresolvedAcceptance.amount;
    await assertFinancialState({
      available: expectedAvailable,
      reserved: unresolvedAcceptance.amount,
      walletBalance: walletBalanceAfterWithdrawal,
    });

    const oneYear = 366n * 24n * 60n * 60n;
    const observedAt = await advancePastDeadline(unresolvedAcceptance.deadline, oneYear);
    assert.ok(observedAt - unresolvedAcceptance.deadline >= oneYear);
    const explicitSync = await directAuthenticatedRequest(owner.context, "/api/sync", { method: "POST" });
    assert.equal(explicitSync.status, 200);

    const chainReport = await publicClient.readContract({
      address: ready.contractAddress,
      abi: bountyLockAbi,
      functionName: "getReport",
      args: [projectId, unresolvedReportId],
    });
    assert.equal(chainReport.status, 1, "No contract timer may settle an unvoted pending report.");
    assert.equal(chainReport.amount, unresolvedAcceptance.amount);
    assert.equal(chainReport.deadline, unresolvedAcceptance.deadline);
    const databaseState = await databaseReport(unresolvedReportId);
    assert.equal(databaseState.status, "pending");
    assert.equal(databaseState.agreed_amount, unresolvedAcceptance.amount.toString());
    assert.equal(databaseState.approvals, 0);
    assert.equal(databaseState.rejections, 0);
    const apiState = await reportApi(researcher.context, unresolvedReportId);
    assert.equal(apiState.status, "pending");
    assert.equal(apiState.agreedAmount, unresolvedAcceptance.amount.toString());
    assert.equal(apiState.deadline, unresolvedAcceptance.deadline.toString());
    const votes = await database.query(
      "SELECT count(*)::integer AS count FROM report_votes WHERE project_id = $1 AND report_id = $2",
      [Buffer.from(projectId.slice(2), "hex"), Buffer.from(unresolvedReportId.slice(2), "hex")],
    );
    assert.equal(votes.rows[0].count, 0);
    const history = await reportHistory(researcher.context, unresolvedReportId);
    assert.deepEqual(history.map((entry) => entry.event), ["ReportAccepted"]);
    await assertAppliedEvents(unresolvedAcceptance.transaction.hash, ["ReportAccepted"]);

    const expectedProject = await assertFinancialState({
      available: expectedAvailable,
      reserved: unresolvedAcceptance.amount,
      walletBalance: walletBalanceAfterWithdrawal,
    });
    assert.equal(expectedProject.chainProject.availableBalance, expectedAvailable);
    assert.equal(expectedProject.chainProject.reservedBalance, unresolvedAcceptance.amount);
    await selectReport(owner.page, unresolvedTitle);
    await owner.page.getByText("목표 시각 이후에도 투표 가능", { exact: false }).waitFor({
      state: "visible",
      timeout: timeoutMs,
    });
    assert.equal(await owner.page.getByRole("button", { name: "승인 투표", exact: true }).count(), 1);
    assert.equal(await owner.page.getByRole("button", { name: "반려 투표", exact: true }).count(), 1);
    databaseAssertions.push({
      assertion: "unvoted reserve stays pending and unavailable more than one year after its deadline, even after explicit API sync",
      passed: true,
      projectId,
      reportId: unresolvedReportId,
      amount: unresolvedAcceptance.amount.toString(),
      deadline: unresolvedAcceptance.deadline.toString(),
      observedAt: observedAt.toString(),
      elapsedAfterDeadlineSeconds: (observedAt - unresolvedAcceptance.deadline).toString(),
      acceptanceTxHash: unresolvedAcceptance.transaction.hash,
      explicitSyncStatus: explicitSync.status,
      reportHistory: history.map((entry) => entry.event),
      availableBalance: expectedAvailable.toString(),
      reservedBalance: unresolvedAcceptance.amount.toString(),
      voteCount: votes.rows[0].count,
    });
    currentPage = owner.page;
    await capture(owner.page, "owner-unresolved-reserve-after-one-year.png");
  });

  await action("discard approval-recovery response after wallet switch", async () => {
    const ownerAddress = signerAccounts[0].address;
    const switchedAddress = signerAccounts[3].address;
    const approvalClient = walletClients.get(ownerAddress.toLowerCase());
    const approvalHash = await approvalClient.writeContract({
      account: signerAccounts[0],
      address: ready.tokenAddress,
      abi: tokenAbi,
      functionName: "approve",
      args: [ready.contractAddress, 1n],
    });
    const approvalReceipt = await publicClient.waitForTransactionReceipt({ hash: approvalHash });
    assert.equal(approvalReceipt.status, "success");
    const recoveryKey = `${ownerAddress.toLowerCase()}:${ready.chainId}`;
    await owner.page.evaluate(({ key, hash, id }) => {
      window.localStorage.setItem(`bl-transaction-recovery:${key}`, JSON.stringify({
        hash,
        kind: "deposit-approval",
        projectId: id,
        amount: "1",
      }));
    }, { key: recoveryKey, hash: approvalHash, id: projectId });
    await owner.page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
    const recoveryButton = owner.page.getByRole("button", { name: "거래 결과 복구", exact: true });
    await recoveryButton.waitFor({ state: "visible", timeout: timeoutMs });
    const approvalRecoveryCopy = await owner.page.locator('[aria-label="미확인 거래 복구"]').innerText();
    assert.match(
      approvalRecoveryCopy,
      /승인 해시를 확인한 뒤 프로젝트 입금을 위한 새 거래 서명을 요청합니다\. 승인을 다시 보내지는 않습니다\./,
    );

    const path = `**/api/projects/${projectId}/transactions/deposit`;
    const gate = gateRealApiResponse(owner.page, path);
    const walletRequests = [];
    const recordWalletRequest = (request) => walletRequests.push(request);
    try {
      await gate.ready;
      walletEvents.on("transactionRequested", recordWalletRequest);
      await recoveryButton.click();
      const prepared = await bounded(gate.reached, timeoutMs, "Real approval-recovery deposit preparation");
      assert.equal(prepared.response.status(), 200);
      const preparedBody = await prepared.response.json();
      assert.equal(preparedBody.escrowTransaction.to.toLowerCase(), ready.contractAddress.toLowerCase());
      await owner.page.evaluate(() => window.__bountyLockTestWallet.selectAccount(3));
      await owner.page.getByRole("heading", { name: "서버 challenge에 서명해 주세요" }).waitFor({
        state: "visible",
        timeout: timeoutMs,
      });
      const deliveredPreparation = watch(owner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === `/api/projects/${projectId}/transactions/deposit` &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      const newChallenge = watch(owner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/challenge" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      const newVerification = watch(owner.page.waitForResponse((response) => (
        new URL(response.url()).pathname === "/api/auth/verify" &&
        response.request().method() === "POST"
      ), { timeout: timeoutMs }));
      gate.release();
      await owner.page.getByRole("region", { name: "제보함" })
        .getByRole("button", { name: "지갑 인증", exact: true })
        .click();
      const deliveredResult = await deliveredPreparation;
      if (deliveredResult.error) throw deliveredResult.error;
      assert.equal(deliveredResult.value.status(), 200);
      const [challengeResult, verificationResult] = await Promise.all([newChallenge, newVerification]);
      if (challengeResult.error) throw challengeResult.error;
      if (verificationResult.error) throw verificationResult.error;
      assert.equal(verificationResult.value.status(), 200);
      const newSession = await verificationResult.value.json();
      assert.equal(newSession.address.toLowerCase(), switchedAddress.toLowerCase());
      assert.equal(walletRequests.length, 0, "A stale recovery response must not reach the switched wallet.");
      databaseAssertions.push({
        assertion: "a real approval receipt and real deposit-preparation response are discarded after wallet identity changes",
        passed: true,
        approvalHash,
        approvalReceiptStatus: approvalReceipt.status,
        preparedResponseStatus: prepared.response.status(),
        recoveryOwner: ownerAddress,
        switchedWallet: switchedAddress,
        walletRequestsAfterSwitch: walletRequests.length,
        escrowContract: preparedBody.escrowTransaction.to,
      });
    } finally {
      walletEvents.off("transactionRequested", recordWalletRequest);
      await gate.remove();
    }
  });

  await action("reject a reverted approval before deposit recovery", async () => {
    const ownerAddress = signerAccounts[0].address;
    const ownerPage = await newWalletPage(ready, 0);
    const walletRequests = [];
    const recordWalletRequest = (request) => walletRequests.push(request);
    const depositPath = `/api/projects/${projectId}/transactions/deposit`;
    const depositRequests = [];
    const recordDepositRequest = (request) => {
      if (new URL(request.url()).pathname === depositPath && request.method() === "POST") {
        depositRequests.push(request);
      }
    };

    try {
      await authenticate(ownerPage.page, ownerAddress);
      const invalidApprovalHash = await walletClients.get(ownerAddress.toLowerCase()).sendTransaction({
        account: signerAccounts[0],
        to: ready.tokenAddress,
        data: "0xdeadbeef",
        gas: 100_000n,
      });
      const invalidApprovalReceipt = await publicClient.waitForTransactionReceipt({ hash: invalidApprovalHash });
      assert.equal(invalidApprovalReceipt.status, "reverted", "The fixture must use an actually mined reverted transaction.");

      const recoveryKey = `${ownerAddress.toLowerCase()}:${ready.chainId}`;
      await ownerPage.page.evaluate(({ key, hash, id }) => {
        window.localStorage.setItem(`bl-transaction-recovery:${key}`, JSON.stringify({
          hash,
          kind: "deposit-approval",
          projectId: id,
          amount: "1",
        }));
      }, { key: recoveryKey, hash: invalidApprovalHash, id: projectId });
      await ownerPage.page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
      const recoveryButton = ownerPage.page.getByRole("button", { name: "거래 결과 복구", exact: true });
      await recoveryButton.waitFor({ state: "visible", timeout: timeoutMs });
      ownerPage.page.on("request", recordDepositRequest);
      walletEvents.on("transactionRequested", recordWalletRequest);
      await recoveryButton.click();
      await ownerPage.page.getByText("토큰 승인 거래가 체인에서 되돌려져 입금을 진행하지 않았습니다.", { exact: true })
        .waitFor({ state: "visible", timeout: timeoutMs });
      await recoveryButton.waitFor({ state: "detached", timeout: timeoutMs });
      assert.equal(depositRequests.length, 0, "A reverted approval must not prepare an escrow deposit.");
      assert.equal(walletRequests.length, 0, "A reverted approval must not prompt a follow-up wallet transaction.");
      const remainingRecovery = await ownerPage.page.evaluate((key) => (
        window.localStorage.getItem(`bl-transaction-recovery:${key}`)
      ), recoveryKey);
      assert.equal(remainingRecovery, null);
      databaseAssertions.push({
        assertion: "a genuinely reverted approval receipt clears its recovery record without preparing or sending an escrow transaction",
        passed: true,
        approvalHash: invalidApprovalHash,
        approvalReceiptStatus: invalidApprovalReceipt.status,
        followUpPrepareRequests: depositRequests.length,
        followUpWalletRequests: walletRequests.length,
        recoveryRecordCleared: remainingRecovery === null,
      });
    } finally {
      ownerPage.page.off("request", recordDepositRequest);
      walletEvents.off("transactionRequested", recordWalletRequest);
      await ownerPage.context.close();
    }
  });
}

async function runVisual(ready) {
  const { researcher, projectId, reportId, reportTitle } = await runCore(ready);
  const runtimeContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const runtimePage = await runtimeContext.newPage();
  try {
    await action("production runtime-config RPC failures are localized and retryable", async () => {
      currentPage = runtimePage;
      const failedRuntimeResponse = watch(runtimePage.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/runtime-config" && response.request().method() === "GET";
      }, { timeout: timeoutMs }));
      let chainFaultAttempted = false;
      let runtimeFailureStatus;
      try {
        chainFaultAttempted = true;
        await setFixtureChainId(ready, ready.chainId + 1);
        await runtimePage.goto(ready.origin, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        const failedResult = await failedRuntimeResponse;
        if (failedResult.error) throw failedResult.error;
        assert.equal(failedResult.value.status(), 503);
        runtimeFailureStatus = failedResult.value.status();
        const failureBody = await failedResult.value.json();
        assert.match(failureBody.error, new RegExp(`RPC chain mismatch: expected ${ready.chainId}, got ${ready.chainId + 1}`));

        const failureCopy = "프로젝트 연결 정보를 불러오지 못했습니다. 로컬 체인 연결을 확인한 뒤 다시 시도해 주세요.";
        const failureAlert = runtimePage.getByText(failureCopy, { exact: true });
        await failureAlert.waitFor({ state: "visible", timeout: timeoutMs });
        assert.equal((await failureAlert.textContent())?.trim(), failureCopy);
        assert.equal(await runtimePage.locator(".bl-product__runtime-diagnostics").count(), 0);
        assert.doesNotMatch(
          await runtimePage.locator("body").innerText(),
          /RPC chain mismatch|expected 31337, got 31338|Version:|@wagmi|@viem|TypeError/,
        );
        await capture(runtimePage, "runtime-config-rpc-failure-1280.png");
      } finally {
        if (chainFaultAttempted) await setFixtureChainId(ready, ready.chainId);
      }

      const retriedRuntimeResponse = watch(runtimePage.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/runtime-config" &&
          response.request().method() === "GET" &&
          response.status() === 200;
      }, { timeout: timeoutMs }));
      await runtimePage.getByRole("button", { name: "다시 확인", exact: true }).click();
      const retriedResult = await retriedRuntimeResponse;
      if (retriedResult.error) throw retriedResult.error;
      assert.equal(retriedResult.value.status(), 200);
      await runtimePage.locator(".bl-product__content").waitFor({ state: "visible", timeout: timeoutMs });
      await runtimePage.locator(".bl-product__content")
        .getByRole("button", { name: "지갑 연결", exact: true })
        .waitFor({ state: "visible", timeout: timeoutMs });
      visualAssertions.push({
        kind: "runtime-config-owned-rpc-failure",
        failureStatus: runtimeFailureStatus,
        retryStatus: retriedResult.value.status(),
        localized: true,
        diagnosticsHidden: true,
      });
      await capture(runtimePage, "runtime-config-retried-1280.png");
    });
  } finally {
    await runtimeContext.close();
  }

  const noWalletContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const noWalletPage = await noWalletContext.newPage();
  await action("missing browser wallet errors stay localized in the production workspace", async () => {
    currentPage = noWalletPage;
    await noWalletPage.goto(ready.origin, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    const authGate = noWalletPage.locator(".bl-product__content");
    const connectButton = authGate.getByRole("button", { name: "지갑 연결", exact: true });
    await connectButton.waitFor({ state: "visible", timeout: timeoutMs });
    await connectButton.click();
    const missingWalletCopy = "브라우저 지갑을 찾지 못했습니다. 지갑을 설치하거나 연결 상태를 확인해 주세요.";
    await noWalletPage.waitForFunction((copy) => (
      Array.from(document.querySelectorAll(".bl-product__content [role=alert]"))
        .some((element) => element.textContent?.trim() === copy)
    ), missingWalletCopy, { timeout: timeoutMs });
    const alerts = await authGate.locator("[role=alert]").allTextContents();
    assert.ok(alerts.includes(missingWalletCopy));
    assert.doesNotMatch(alerts.join(" "), /Provider not found|Version:|@wagmi/);
    await capture(noWalletPage, "no-injected-wallet-1280.png");
  });

  const failedApiWallet = await newWalletPage(ready, 0);
  await action("production API failures show a localized summary without technical details", async () => {
    currentPage = failedApiWallet.page;
    await failedApiWallet.page.goto(ready.origin, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    const authGate = failedApiWallet.page.locator(".bl-product__content");
    await authGate.getByRole("button", { name: "지갑 연결", exact: true }).click();
    const signIn = authGate.getByRole("button", { name: "지갑 인증", exact: true });
    await signIn.waitFor({ state: "visible", timeout: timeoutMs });
    const challengeFailureResponse = watch(failedApiWallet.page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/auth/challenge" && response.request().method() === "POST";
    }, { timeout: timeoutMs }));
    let chainFaultAttempted = false;
    try {
      chainFaultAttempted = true;
      await setFixtureChainId(ready, ready.chainId + 1);
      await signIn.click();
      const failureResult = await challengeFailureResponse;
      if (failureResult.error) throw failureResult.error;
      assert.equal(failureResult.value.status(), 503);
      const failureBody = await failureResult.value.json();
      assert.match(
        failureBody.error,
        new RegExp(`RPC chain mismatch: expected ${ready.chainId}, got ${ready.chainId + 1}`),
      );
      const failureCopy = "지원하지 않는 네트워크입니다. 안내된 네트워크로 전환한 뒤 다시 시도해 주세요.";
      await authGate.getByText(failureCopy, { exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
      const alerts = await authGate.locator("[role=alert]").allTextContents();
      assert.ok(alerts.includes(failureCopy));
      assert.doesNotMatch(alerts.join(" "), /RPC chain mismatch|expected 31337, got 31338|Version:|@wagmi|@viem|TypeError/);
      visualAssertions.push({
        kind: "auth-challenge-owned-rpc-failure",
        status: failureResult.value.status(),
        localized: true,
        technicalDetailsHidden: true,
      });
      await capture(failedApiWallet.page, "localized-api-failure-1280.png");
    } finally {
      if (chainFaultAttempted) await setFixtureChainId(ready, ready.chainId);
    }
  });

  await noWalletContext.close();
  await failedApiWallet.context.close();
  const owner = await newWalletPage(ready, 0);
  currentPage = owner.page;
  await action("owner opens the real authenticated report view", async () => {
    await owner.page.setViewportSize({ width: 375, height: 900 });
    await owner.page.goto(ready.origin, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await owner.page.locator(".bl-product__topbar").waitFor({ state: "visible", timeout: timeoutMs });
    const topbarHeightBeforeAuthentication = await owner.page.locator(".bl-product__topbar").evaluate((element) => (
      element.getBoundingClientRect().height
    ));
    await authenticate(owner.page, signerAccounts[0].address);
    await owner.page.locator(".bl-product__project-balances--values").waitFor({ state: "visible", timeout: timeoutMs });
    const topbarHeightAfterAuthentication = await owner.page.locator(".bl-product__topbar").evaluate((element) => (
      element.getBoundingClientRect().height
    ));
    assert.ok(
      Math.abs(topbarHeightAfterAuthentication - topbarHeightBeforeAuthentication) <= 1,
      `The mobile header must reserve its authenticated project and wallet rows: ${topbarHeightBeforeAuthentication}px -> ${topbarHeightAfterAuthentication}px.`,
    );
    visualAssertions.push({
      kind: "mobile-header-stability",
      width: 375,
      heightBeforeAuthentication: topbarHeightBeforeAuthentication,
      heightAfterAuthentication: topbarHeightAfterAuthentication,
    });
    const reportRow = owner.page.getByRole("button", { name: reportTitle });
    await reportRow.waitFor({ state: "visible", timeout: timeoutMs });
    await reportRow.click();
    await owner.page.getByRole("heading", { name: reportTitle, exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
  });

  const reviewer = await newWalletPage(ready, 1);
  currentPage = reviewer.page;
  await action("assigned reviewer opens the real authenticated report view", async () => {
    await authenticate(reviewer.page, signerAccounts[1].address);
    const reportRow = reviewer.page.getByRole("button", { name: reportTitle });
    await reportRow.waitFor({ state: "visible", timeout: timeoutMs });
    await reportRow.click();
    await reviewer.page.getByRole("heading", { name: reportTitle, exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
  });

  visualAssertions.push({
    kind: "reference",
    contract: "DESIGN.md",
    image: "design-concepts/bountylock-neobrutalism-final.png",
    projectId,
    reportId,
  });

  const inspectViewport = async (role, page, width) => action(`${role} product view at ${width}px has no clipping or overlap`, async () => {
    currentPage = page;
    await page.setViewportSize({ width, height: 900 });
    await page.waitForFunction((expectedWidth) => window.innerWidth === expectedWidth, width, { timeout: timeoutMs });
    await page.evaluate(() => window.scrollTo(0, 0));
    const geometry = await page.evaluate(() => {
      const readBox = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          clientWidth: element.clientWidth,
          clientHeight: element.clientHeight,
          scrollWidth: element.scrollWidth,
          scrollHeight: element.scrollHeight,
        };
      };
      const root = document.querySelector(".bl-product");
      const rootRect = root?.getBoundingClientRect();
      const rootStyle = root ? getComputedStyle(root) : null;
      const bodyStyle = getComputedStyle(document.body);
      const bodyChildren = Array.from(document.body.children).map((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          tag: element.tagName.toLowerCase(),
          id: element.id,
          className: typeof element.className === "string" ? element.className : "",
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
          display: style.display,
          position: style.position,
          marginBlockStart: style.marginBlockStart,
          marginBlockEnd: style.marginBlockEnd,
          overflowY: style.overflowY,
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
        };
      });
      const landmarks = {
        topbar: readBox(".bl-product__topbar"),
        frame: readBox(".bl-product__frame"),
        rail: readBox(".bl-product__rail"),
        content: readBox(".bl-product__content"),
        list: readBox(".bl-product__list"),
        detail: readBox(".bl-product__detail"),
      };
      const headerItems = [".bl-product__brand", ".bl-product__project-picker", ".bl-product__balances", ".bl-product__account"]
        .map((selector) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          return { selector, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
        });
      const visibleHeaderItems = headerItems.filter(Boolean);
      const headerRowsOrdered = visibleHeaderItems.every((item, index) => item.width > 0 &&
        (index === 0 || item.top >= visibleHeaderItems[index - 1].bottom - 1));
      const headerRowsWide = visibleHeaderItems.filter((item) => item.selector !== ".bl-product__brand")
        .every((item) => item.width >= window.innerWidth - 40);
      const headerInsideViewport = visibleHeaderItems.every((item) => item.left >= -1 && item.right <= window.innerWidth + 1);
      const projectBalancesVisible = Boolean(document.querySelector(".bl-product__project-balances--values"));
      const timestampUsesKst = document.querySelector(".bl-product__detail")?.textContent?.includes("KST") ?? false;
      const interactiveOverflow = Array.from(document.querySelectorAll("button, a, input, select, textarea"))
        .filter((element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0 &&
            (rect.left < -1 || rect.right > window.innerWidth + 1);
        })
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          label: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
          left: element.getBoundingClientRect().left,
          right: element.getBoundingClientRect().right,
        }));
      const horizontalScrollRegions = Object.entries(landmarks)
        .filter(([, box]) => box && box.scrollWidth > box.clientWidth + 1)
        .map(([name]) => name);
      const verticalScrollRegions = Array.from(document.querySelectorAll("main, main *"))
        .filter((element) => {
          const overflowY = getComputedStyle(element).overflowY;
          return ["auto", "scroll"].includes(overflowY) && element.scrollHeight > element.clientHeight + 1;
        })
        .map((element) => element.classList.contains("bl-product__content") ? ".bl-product__content" : element.tagName.toLowerCase());
      const desktop = window.innerWidth > 1024;
      const ordered = desktop
        ? landmarks.rail.right <= landmarks.content.left + 1 && landmarks.list.right <= landmarks.detail.left + 1
        : landmarks.rail.bottom <= landmarks.content.top + 1 && landmarks.list.bottom <= landmarks.detail.top + 1;
      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        documentWidth: document.documentElement.scrollWidth,
        documentClientHeight: document.documentElement.clientHeight,
        documentScrollHeight: document.documentElement.scrollHeight,
        windowScrollY: window.scrollY,
        bodyWidth: document.body.scrollWidth,
        documentOverflowY: getComputedStyle(document.documentElement).overflowY,
        body: {
          height: document.body.getBoundingClientRect().height,
          clientHeight: document.body.clientHeight,
          scrollHeight: document.body.scrollHeight,
          minHeight: bodyStyle.minHeight,
          overflowY: bodyStyle.overflowY,
        },
        root: rootRect && rootStyle ? {
          top: rootRect.top,
          bottom: rootRect.bottom,
          height: rootRect.height,
          clientHeight: root?.clientHeight ?? null,
          scrollHeight: root?.scrollHeight ?? null,
          overflowY: rootStyle.overflowY,
        } : null,
        bodyChildren,
        verticalScrollRegions,
        contentClientHeight: landmarks.content?.clientHeight ?? null,
        contentScrollHeight: landmarks.content?.scrollHeight ?? null,
        contentOverflowY: getComputedStyle(document.querySelector(".bl-product__content")).overflowY,
        landmarks,
        headerItems,
        headerRowsOrdered,
        headerRowsWide,
        headerInsideViewport,
        projectBalancesVisible,
        timestampUsesKst,
        interactiveOverflow,
        horizontalScrollRegions,
        ordered,
      };
    });
    assert.equal(geometry.viewportWidth, width);
    assert.ok(geometry.documentWidth <= width + 1, `Document overflows at ${width}px: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.bodyWidth <= width + 1, `Body overflows at ${width}px: ${JSON.stringify(geometry)}`);
    assert.deepEqual(geometry.interactiveOverflow, [], `Interactive content is clipped at ${width}px: ${JSON.stringify(geometry.interactiveOverflow)}`);
    assert.deepEqual(geometry.horizontalScrollRegions, [], `Primary layout region overflows at ${width}px: ${JSON.stringify(geometry.horizontalScrollRegions)}`);
    assert.ok(geometry.ordered, `Product columns overlap or appear out of order at ${width}px: ${JSON.stringify(geometry.landmarks)}`);
    assert.ok(geometry.timestampUsesKst, `Product timestamps must state their KST display zone at ${width}px.`);
    if (width > 1024) {
      assert.ok(
        Math.abs(geometry.landmarks.frame.top - geometry.landmarks.topbar.bottom) <= 1,
        `Desktop frame must begin below the measured topbar at ${width}px: ${JSON.stringify(geometry.landmarks)}`,
      );
      assert.ok(
        Math.abs(geometry.landmarks.frame.bottom - geometry.viewportHeight) <= 1,
        `Desktop frame must fill the space left by the actual topbar at ${width}px: ${JSON.stringify(geometry.landmarks)}`,
      );
      assert.ok(
        geometry.documentScrollHeight <= geometry.documentClientHeight + 1,
        `Desktop document must not add a second vertical scroll at ${width}px: ${JSON.stringify(geometry)}`,
      );
      assert.equal(geometry.windowScrollY, 0);
      assert.equal(geometry.contentOverflowY, "auto");
      assert.ok(
        geometry.verticalScrollRegions.every((region) => region === ".bl-product__content"),
        `The workspace content must own the only desktop element scroll at ${width}px: ${JSON.stringify(geometry.verticalScrollRegions)}`,
      );
    } else {
      assert.equal(geometry.contentOverflowY, "visible", "Mobile workspace content must remain in document flow.");
    }
    if (width <= 768) {
      assert.ok(geometry.headerRowsOrdered, `Mobile header rows overlap at ${width}px: ${JSON.stringify(geometry.headerItems)}`);
      assert.ok(geometry.headerRowsWide, `Mobile balances/account controls are squeezed at ${width}px: ${JSON.stringify(geometry.headerItems)}`);
      assert.ok(geometry.headerInsideViewport, `Mobile header content escapes the viewport at ${width}px: ${JSON.stringify(geometry.headerItems)}`);
      assert.ok(
        geometry.headerItems.some((item) => item?.selector === ".bl-product__balances"),
        "The connected wallet balance remains visible in the shared header.",
      );
      assert.equal(
        geometry.projectBalancesVisible,
        role === "owner",
        `Project treasury values must follow workspace authorization for ${role}.`,
      );
    }
    visualAssertions.push({ kind: "viewport", role, width, ...geometry });
    await capture(page, `visual-${role}-${width}.png`);
  });

  const widths = [375, 768, 1280, 1586];
  for (const [role, page] of [["researcher", researcher.page], ["owner", owner.page]]) {
    for (const width of widths) await inspectViewport(role, page, width);
  }
  await inspectViewport("reviewer", reviewer.page, 1280);

  await action("keyboard navigation moves focus with a visible focus ring", async () => {
    currentPage = owner.page;
    await owner.page.setViewportSize({ width: 1280, height: 900 });
    await owner.page.getByRole("button", { name: "제보함", exact: true }).focus();
    await owner.page.keyboard.press("Tab");
    const settings = owner.page.getByRole("button", { name: "프로젝트 설정", exact: true });
    const focus = await settings.evaluate((element) => ({
      active: element === document.activeElement,
      visible: element.matches(":focus-visible"),
      outlineStyle: getComputedStyle(element).outlineStyle,
      outlineWidth: getComputedStyle(element).outlineWidth,
    }));
    assert.equal(focus.active, true);
    assert.equal(focus.visible, true);
    assert.notEqual(focus.outlineStyle, "none");
    assert.ok(Number.parseFloat(focus.outlineWidth) > 0);
    visualAssertions.push({ kind: "keyboard-focus", ...focus });
    await capture(owner.page, "visual-keyboard-focus-1280.png");
    await owner.page.keyboard.press("Enter");
    await owner.page.getByRole("heading", { name: "프로젝트 정보 수정", exact: true }).waitFor({ state: "visible", timeout: timeoutMs });
  });

  await action("reduced-motion preference disables control animation", async () => {
    currentPage = owner.page;
    const button = owner.page.locator(".bl-button").first();
    const normalDuration = await button.evaluate((element) => getComputedStyle(element).transitionDuration);
    await owner.page.emulateMedia({ reducedMotion: "reduce" });
    const reduced = await button.evaluate((element) => ({
      matches: matchMedia("(prefers-reduced-motion: reduce)").matches,
      transitionDuration: getComputedStyle(element).transitionDuration,
      animationName: getComputedStyle(element).animationName,
    }));
    assert.ok(normalDuration.split(",").some((duration) => Number.parseFloat(duration) > 0));
    assert.equal(reduced.matches, true);
    assert.ok(reduced.transitionDuration.split(",").every((duration) => Number.parseFloat(duration) === 0));
    assert.equal(reduced.animationName, "none");
    visualAssertions.push({ kind: "reduced-motion", normalDuration, ...reduced });
    await capture(owner.page, "visual-reduced-motion-1280.png");
  });
}

async function runProductionAudit(ready) {
  const { researcher, reportTitle } = await runCore(ready);
  currentPage = researcher.page;
  assert.ok(chromeDebugPort, "The audit scenario must expose only its isolated Chrome instance to Lighthouse.");

  const { stdout } = await execFileAsync("npm", ["root", "-g"], { timeout: timeoutMs, maxBuffer: 4_096 });
  const lighthouseRoot = join(stdout.trim(), "lighthouse");
  const lighthousePackagePath = join(lighthouseRoot, "package.json");
  const lighthousePackage = JSON.parse(await readFile(lighthousePackagePath, "utf8"));
  const { default: lighthouse, desktopConfig } = await import(pathToFileURL(join(lighthouseRoot, "core/index.js")).href);
  const puppeteer = createRequire(lighthousePackagePath)("puppeteer-core");
  assert.equal(lighthousePackage.name, "lighthouse", "A global Lighthouse installation is required for the production audit scenario.");
  lighthouseBrowser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${chromeDebugPort}`,
    defaultViewport: null,
  });

  const targetUrl = researcher.page.url();
  const puppeteerPages = await lighthouseBrowser.pages();
  const auditPage = puppeteerPages.find((page) => page.url() === targetUrl);
  assert.ok(auditPage, "Lighthouse must attach to the authenticated Playwright product page in the same Chrome process.");
  await auditPage.evaluateOnNewDocument(() => {
    window.__bountyLockLayoutShifts = [];
    const selectorFor = (node) => {
      if (!(node instanceof Element)) return node?.nodeName ?? null;
      const classes = [...node.classList].join(".");
      return `${node.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`;
    };
    new PerformanceObserver((list) => {
      window.__bountyLockLayoutShifts.push(...list.getEntries().map((entry) => ({
        value: entry.value,
        hadRecentInput: entry.hadRecentInput,
        sources: entry.sources.map((source) => ({
          selector: selectorFor(source.node),
          previousRect: source.previousRect,
          currentRect: source.currentRect,
        })),
      })));
    }).observe({ type: "layout-shift", buffered: true });
  });
  const chromeVersion = await browser.version();
  const categories = ["performance", "accessibility", "best-practices", "seo"];
  const metrics = [
    "first-contentful-paint",
    "largest-contentful-paint",
    "speed-index",
    "total-blocking-time",
    "cumulative-layout-shift",
  ];
  const median = (values) => {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.floor(sorted.length / 2)];
  };

  for (const formFactor of ["mobile", "desktop"]) {
    const samples = [];
    for (let run = 1; run <= 3; run += 1) {
      const sample = await action(`authenticated production Lighthouse ${formFactor} run ${run}/3`, async () => {
        const result = await bounded(
          lighthouse(
            targetUrl,
            {
              port: chromeDebugPort,
              logLevel: "error",
              output: "json",
              disableStorageReset: true,
              onlyCategories: categories,
              formFactor,
            },
            formFactor === "desktop" ? desktopConfig : undefined,
            auditPage,
          ),
          180_000,
          `Lighthouse ${formFactor} run ${run}/3`,
        );
        const evidencePath = join(runDirectory, `lighthouse-${formFactor}-${run}.json`);
        await writeFile(evidencePath, `${JSON.stringify(result.lhr, null, 2)}\n`);
        assert.ok(result?.lhr && !result.lhr.runtimeError, "Lighthouse must complete against the authenticated production page.");
        for (const category of categories) {
          assert.equal(typeof result.lhr.categories[category]?.score, "number", `Missing Lighthouse category score: ${category}.`);
        }
        assert.equal(result.lhr.audits["label-content-name-mismatch"]?.score, 1, "Visible brand text must be included in the workspace link's accessible name.");
        const layoutShifts = await auditPage.evaluate(() => window.__bountyLockLayoutShifts ?? []);
        return {
          formFactor,
          run,
          report: relative(root, evidencePath),
          finalUrl: result.lhr.finalDisplayedUrl,
          scores: Object.fromEntries(categories.map((category) => [category, result.lhr.categories[category].score])),
          metrics: Object.fromEntries(metrics.map((metric) => [metric, result.lhr.audits[metric].numericValue])),
          layoutShifts,
          failedAudits: Object.values(result.lhr.audits)
            .filter((audit) => audit.score !== null && audit.score < 1 && audit.scoreDisplayMode !== "notApplicable")
            .map((audit) => ({ id: audit.id, title: audit.title, score: audit.score, displayValue: audit.displayValue ?? null })),
        };
      });
      samples.push(sample);
      lighthouseAudit.push(sample);
    }

    lighthouseAudit.push({
      formFactor,
      median: {
        scores: Object.fromEntries(categories.map((category) => [
          category,
          median(samples.map((sample) => sample.scores[category])),
        ])),
        metrics: Object.fromEntries(metrics.map((metric) => [
          metric,
          median(samples.map((sample) => sample.metrics[metric])),
        ])),
      },
    });
  }

  await researcher.page.setViewportSize({ width: 1280, height: 900 });
  await capture(researcher.page, "authenticated-production-audit.png");

  let resolveScanReady;
  const scanReady = new Promise((resolvePromise) => {
    resolveScanReady = resolvePromise;
  });
  await researcher.context.exposeFunction("__bountyLockReactScanReady", (result) => {
    resolveScanReady(result);
  });
  let resolveReactScanCommit;
  const reactScanCommit = new Promise((resolvePromise) => { resolveReactScanCommit = resolvePromise; });
  await researcher.context.exposeFunction("__bountyLockReactScanCommit", resolveReactScanCommit);
  const scanDist = resolve(root, "node_modules/react-scan/dist");
  const bippyPackagePath = createRequire(resolve(root, "node_modules/react-scan/package.json"))
    .resolve("bippy/package.json");
  const bippyDist = resolve(dirname(bippyPackagePath), "dist");
  const reactScanModuleUrl = new URL("/__bountylock-audit/react-scan/lite/index.mjs", ready.origin).href;
  const moduleRoute = async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const prefix = "/__bountylock-audit/";
    const resource = pathname.slice(prefix.length);
    const [packageName, ...parts] = resource.split("/");
    const basePath = packageName === "react-scan" ? scanDist : packageName === "bippy" ? bippyDist : null;
    if (!basePath || !parts.length) {
      await route.abort();
      throw new Error(`Unexpected React Scan module request: ${pathname}`);
    }
    const modulePath = resolve(basePath, ...parts);
    assert.ok(modulePath.startsWith(`${basePath}${sep}`), "React Scan module path must stay inside its installed package.");
    const source = pathname === "/__bountylock-audit/react-scan/lite/index.mjs"
      ? (await readFile(modulePath, "utf8"))
        .replaceAll('"bippy/source"', `"${ready.origin}/__bountylock-audit/bippy/source.js"`)
        .replaceAll('"bippy"', `"${ready.origin}/__bountylock-audit/bippy/index.js"`)
      : await readFile(modulePath);
    await route.fulfill({
      status: 200,
      contentType: "text/javascript",
      headers: { "access-control-allow-origin": "*" },
      body: source,
    });
  };
  const nextStaticRoute = async (route) => {
    const readyState = await bounded(scanReady, timeoutMs, "React Scan Lite initialization before React mounts");
    if (readyState.error) throw new Error(readyState.error);
    await route.continue();
  };

  await researcher.context.route("**/__bountylock-audit/**", moduleRoute);
  await researcher.context.route("**/_next/static/**", nextStaticRoute);
  await researcher.context.addInitScript((moduleUrl) => {
    window.__bountyLockReactScanEvents = [];
    import(moduleUrl)
      .then(({ instrument }) => {
        const handle = instrument({
          onEvent: (event) => {
            const fibers = event.tree?.map((fiber) => ({
              name: fiber.name,
              fiberId: fiber.fiberId ?? null,
              depth: fiber.depth,
              actualDuration: fiber.actualDuration,
              ownerName: fiber.ownerName ?? null,
              source: fiber.source ?? null,
              changeDescription: fiber.changeDescription ?? null,
            })) ?? [];
            const summary = {
              kind: event.kind,
              timestamp: event.timestamp,
              available: event.available ?? null,
              reason: event.reason ?? null,
              reactVersion: event.reactVersion ?? null,
              componentCount: event.tree?.length ?? null,
              fibers,
            };
            window.__bountyLockReactScanEvents.push(summary);
            if (event.kind === "commit") {
              void window.__bountyLockReactScanCommit({
                timestamp: event.timestamp,
                priorityName: event.priorityName ?? null,
                componentCount: fibers.length,
                fibers,
              });
            }
          },
          recordChangeDescriptions: true,
          includeFiberSource: true,
          includeFiberIdentity: true,
        });
        window.__bountyLockReactScanActive = handle.isActive();
        void window.__bountyLockReactScanReady({ active: handle.isActive() });
      })
      .catch((error) => {
        window.__bountyLockReactScanInitializationError = String(error);
        void window.__bountyLockReactScanReady({ error: String(error) });
      });
  }, reactScanModuleUrl);

  try {
    await researcher.page.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
    await researcher.page.getByRole("heading", { name: reportTitle, exact: true })
      .waitFor({ state: "visible", timeout: timeoutMs });
    const initialCommit = await bounded(reactScanCommit, timeoutMs, "React Scan Lite production commit event");
    const reactScanEvents = await researcher.page.evaluate(() => ({
      active: window.__bountyLockReactScanActive === true,
      initializationError: window.__bountyLockReactScanInitializationError ?? null,
      events: window.__bountyLockReactScanEvents ?? [],
    }));
    assert.equal(reactScanEvents.active, true, "React Scan Lite must initialize before production React mounts.");
    assert.equal(reactScanEvents.initializationError, null);
    assert.ok(reactScanEvents.events.some((event) => event.kind === "renderer-injected"));
    const profilingStatus = reactScanEvents.events.find((event) => event.kind === "profiling-hooks-status");
    assert.ok(profilingStatus, "React Scan Lite must report production profiling-hook availability.");
    assert.ok(reactScanEvents.events.some((event) => event.kind === "commit"));
    const componentCounts = {};
    for (const event of reactScanEvents.events.filter((item) => item.kind === "commit")) {
      for (const fiber of event.fibers) componentCounts[fiber.name] = (componentCounts[fiber.name] ?? 0) + 1;
    }
    const reactScanEvidence = {
      reactScanVersion: JSON.parse(await readFile(resolve(root, "node_modules/react-scan/package.json"), "utf8")).version,
      reactVersion: profilingStatus.reactVersion,
      productionProfilingHooksAvailable: profilingStatus.available,
      profilingHooksReason: profilingStatus.reason,
      initializedBeforeReactMount: reactScanEvents.active,
      rendererInjected: reactScanEvents.events.some((event) => event.kind === "renderer-injected"),
      commitCount: reactScanEvents.events.filter((event) => event.kind === "commit").length,
      eventKinds: Object.fromEntries([...new Set(reactScanEvents.events.map((event) => event.kind))]
        .map((kind) => [kind, reactScanEvents.events.filter((event) => event.kind === kind).length])),
      componentCommitCounts: componentCounts,
      firstCommit: initialCommit,
      events: reactScanEvents.events,
    };
    await writeFile(join(runDirectory, "react-scan-production.json"), `${JSON.stringify(reactScanEvidence, null, 2)}\n`);
  } finally {
    await researcher.context.unroute("**/_next/static/**", nextStaticRoute);
    await researcher.context.unroute("**/__bountylock-audit/**", moduleRoute);
  }

  await writeFile(join(runDirectory, "lighthouse-summary.json"), `${JSON.stringify({
    lighthouseVersion: lighthousePackage.version,
    chromeVersion,
    samePlaywrightBrowser: true,
    authenticatedUrl: targetUrl,
    runsPerFormFactor: 3,
    categories,
    metrics,
    results: lighthouseAudit,
    reactScanEvidence: relative(root, join(runDirectory, "react-scan-production.json")),
  }, null, 2)}\n`);
  await lighthouseBrowser.disconnect();
  lighthouseBrowser = undefined;
}

async function pathExists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function rpcClosed(url) {
  try {
    await jsonRpc(url, "eth_chainId", [], 2_000);
    return false;
  } catch {
    return true;
  }
}

async function endpointClosed(url) {
  try {
    await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2_000) });
    return false;
  } catch {
    return true;
  }
}

async function stopFixture() {
  if (!fixtureProcess) return { fixtureStarted: false };
  let exit;
  if (fixtureProcess.exitCode === null && fixtureProcess.signalCode === null) {
    const exitEvent = once(fixtureProcess, "exit");
    fixtureProcess.kill("SIGTERM");
    exit = await bounded(exitEvent, 20_000, "Fixture shutdown");
  } else {
    exit = await fixtureExitPromise;
  }
  const cleanup = cleanupRecord ?? await bounded(cleanupRecordPromise, 10_000, "Fixture cleanup receipt");
  const storagePath = fixtureReady?.storageDir ?? cleanup.storageDir;
  const nextBuildPath = fixtureReady?.nextBuildDir ?? cleanup.nextBuildDir;
  const rpcUrl = fixtureReady?.rpcUrl ?? cleanup.rpcUrl;
  const appOrigin = fixtureReady?.origin ?? cleanup.appOrigin;
  const storagePathAbsent = !(await pathExists(storagePath));
  const nextBuildPathAbsent = !(await pathExists(nextBuildPath));
  const anvilRpcClosed = rpcUrl ? await rpcClosed(rpcUrl) : cleanup.anvilStopped;
  const appClosed = appOrigin ? await endpointClosed(appOrigin) : cleanup.nextStopped;
  const receipt = {
    fixturePid: fixtureProcess.pid,
    fixtureExit: exit,
    anvilPid: cleanup.anvilPid,
    anvilStopped: cleanup.anvilStopped,
    schema: cleanup.schema,
    schemaDropped: cleanup.schemaDropped,
    storageRemoved: cleanup.storageRemoved,
    storagePath,
    storagePathAbsent,
    nextBuildPath,
    nextBuildRemoved: cleanup.nextBuildRemoved,
    nextBuildPathAbsent,
    nextTsconfigPath: cleanup.nextTsconfigPath,
    nextTsconfigRemoved: cleanup.nextTsconfigRemoved,
    nextEnvRestored: cleanup.nextEnvRestored,
    nextBuildLockPath: cleanup.nextBuildLockPath,
    nextBuildLockReleased: cleanup.nextBuildLockReleased,
    nextStopped: cleanup.nextStopped,
    rpcUrl,
    rpcClosed: anvilRpcClosed,
    appOrigin,
    appClosed,
  };
  if (!receipt.anvilStopped || !cleanup.nextStopped || !cleanup.storageRemoved || !receipt.schemaDropped ||
      !storagePathAbsent || !cleanup.nextBuildRemoved || !nextBuildPathAbsent || !anvilRpcClosed || !appClosed) {
    throw new Error(`Fixture cleanup was incomplete: ${JSON.stringify(receipt)}`);
  }
  return receipt;
}

async function main() {
  await mkdir(runDirectory, { recursive: true });
  let cleanup;
  try {
    assert.ok(["core", "access", "finance", "visual", "audit"].includes(scenario), `Unsupported UI scenario "${scenario}".`);
    if (!process.env.DATABASE_URL) throw new Error("Run through npm run test:product:ui to load apps/web/.env.local.");
    fixtureReady = await startFixture();
    if (scenario === "core") await runCore(fixtureReady);
    else if (scenario === "access") await runAccess(fixtureReady);
    else if (scenario === "finance") await runFinance(fixtureReady);
    else if (scenario === "visual") await runVisual(fixtureReady);
    else await runProductionAudit(fixtureReady);
  } catch (error) {
    failure = { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) };
    if (currentPage) {
      try { await capture(currentPage, "failure-state.png"); } catch {}
    }
  } finally {
    if (database) await database.end().catch((error) => { cleanupError = error instanceof Error ? error.message : String(error); });
    if (lighthouseBrowser) await lighthouseBrowser.disconnect().catch((error) => { cleanupError = error instanceof Error ? error.message : String(error); });
    if (browser) await browser.close().catch((error) => { cleanupError = error instanceof Error ? error.message : String(error); });
    try { cleanup = await stopFixture(); } catch (error) {
      cleanupError = error instanceof Error ? error.message : String(error);
    }
    if (fixtureReady && (!cleanup || [
      "schemaDropped",
      "storageRemoved",
      "anvilStopped",
      "nextBuildRemoved",
      "nextTsconfigRemoved",
      "nextEnvRestored",
      "nextBuildLockReleased",
      "nextStopped",
    ].some((key) => cleanup[key] !== true))) {
      cleanupError = "The isolated fixture cleanup receipt is incomplete.";
    }
    const status = failure || cleanupError ? "failed" : "passed";
    await writeFile(join(runDirectory, "run.json"), `${JSON.stringify({
      status,
      scenario,
      startedAt,
      completedAt: new Date().toISOString(),
      evidenceDirectory: relative(root, runDirectory),
      fixture: fixtureReady ? {
        chainId: fixtureReady.chainId,
        schema: fixtureReady.schema,
        origin: fixtureReady.origin,
        rpcUrl: fixtureReady.rpcUrl,
        nextBuildDir: fixtureReady.nextBuildDir,
        nextTsconfigPath: fixtureReady.nextTsconfigPath,
        contractAddress: fixtureReady.contractAddress,
        tokenAddress: fixtureReady.tokenAddress,
      } : null,
      signers: signerAccounts.map((account, index) => ({
        role: ["owner", "reviewer-1", "reviewer-2", "researcher", "reviewer-3"][index],
        address: account.address,
      })),
      actions: actionLog,
      http: httpLog,
      wallet: walletLog,
      transactionHashes,
      databaseAssertions,
      visualAssertions,
      lighthouseAudit,
      screenshots,
      cleanup: cleanup ?? null,
      failure: failure ?? null,
      cleanupError: cleanupError ?? null,
      fixtureCleanup: cleanupRecord ? {
        schema: cleanupRecord.schema,
        storageDir: cleanupRecord.storageDir,
        storageRemoved: cleanupRecord.storageRemoved,
        anvilPid: cleanupRecord.anvilPid,
        anvilStopped: cleanupRecord.anvilStopped,
        schemaDropped: cleanupRecord.schemaDropped,
        rpcUrl: cleanupRecord.rpcUrl,
        rpcClosed: cleanupRecord.rpcUrl ? await rpcClosed(cleanupRecord.rpcUrl) : cleanupRecord.anvilStopped,
        appOrigin: cleanupRecord.appOrigin,
        appClosed: cleanupRecord.appOrigin ? await endpointClosed(cleanupRecord.appOrigin) : cleanupRecord.nextStopped,
        nextBuildDir: cleanupRecord.nextBuildDir,
        nextBuildRemoved: cleanupRecord.nextBuildRemoved,
        nextTsconfigPath: cleanupRecord.nextTsconfigPath,
        nextTsconfigRemoved: cleanupRecord.nextTsconfigRemoved,
        nextEnvRestored: cleanupRecord.nextEnvRestored,
        nextBuildLockPath: cleanupRecord.nextBuildLockPath,
        nextBuildLockReleased: cleanupRecord.nextBuildLockReleased,
        nextStopped: cleanupRecord.nextStopped,
      } : null,
      fixtureDiagnostics: fixtureDiagnostics ? fixtureDiagnostics.slice(-3_000) : null,
    }, null, 2)}\n`);
  }
  const status = failure || cleanupError ? "failed" : "passed";
  console.log(JSON.stringify({
    status,
    scenario,
    evidenceDirectory: relative(root, runDirectory),
    actions: actionLog.map(({ name, status: actionStatus }) => ({ name, status: actionStatus })),
    cleanup,
    failure: failure?.message ?? cleanupError ?? null,
  }));
  if (status !== "passed") process.exitCode = 1;
}

main();
