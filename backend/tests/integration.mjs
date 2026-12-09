import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, parseEther, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bountyLockAbi } from "../../apps/web/server/abi.mjs";
import { handleApi } from "../../apps/web/server/api.mjs";
import { closeDb, db, sha256 } from "../../apps/web/server/db.mjs";

const root = resolve(".");
const localEnv = Object.fromEntries((await readFile(resolve(root, "apps/web/.env.local"), "utf8"))
  .split(/\r?\n/).filter((line) => line && !line.startsWith("#") && line.includes("="))
  .map((line) => { const i = line.indexOf("="); return [line.slice(0, i), line.slice(i + 1)]; }));
for (const [key, value] of Object.entries(localEnv)) if (!process.env[key]) process.env[key] = value;
const { Client } = pg;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for isolated integration tests.");

const schema = `bl_it_${process.pid}_${randomBytes(4).toString("hex")}`;
const storageDir = resolve(root, ".data/backend-test", schema);
let origin;
let rpcUrl;
Object.assign(process.env, {
  DATABASE_SCHEMA: schema,
  CHAIN_ID: "31337",
  REPORT_STORAGE_DIR: storageDir,
  CHALLENGE_TTL_SECONDS: "300",
  SESSION_TTL_HOURS: "24",
  MAX_ATTACHMENT_BYTES: "1000000",
  SYNC_BLOCK_RANGE: "30",
});

let anvil;
let schemaCreated = false;
let server;
try {
  anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", "0", "--chain-id", "31337"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let anvilOutput = "";
  let anvilError = "";
  rpcUrl = await new Promise((resolveReady, rejectReady) => {
    let settled = false;
    const lines = createInterface({ input: anvil.stdout });
    const timeout = setTimeout(() => finish(new Error(`Anvil readiness timed out. stdout=${anvilOutput} stderr=${anvilError}`)), 30_000);
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      if (error) rejectReady(error);
      else resolveReady(url);
    };
    lines.on("line", (line) => {
      anvilOutput += `${line}\n`;
      const listening = line.match(/Listening on (127\.0\.0\.1):(\d+)/);
      if (listening) finish(null, `http://${listening[1]}:${listening[2]}`);
    });
    anvil.stderr.on("data", (chunk) => { anvilError += chunk.toString(); });
    anvil.once("error", (error) => finish(new Error(`Could not start disposable Anvil: ${error.message}`)));
    anvil.once("exit", (code, signal) => {
      finish(new Error(`Disposable Anvil exited before readiness (code=${code}, signal=${signal}). stdout=${anvilOutput} stderr=${anvilError}`));
    });
  });
  process.env.RPC_URL = rpcUrl;
  const chainIdResponse = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  });
  const chainIdBody = await chainIdResponse.json();
  if (chainIdBody.result !== "0x7a69") throw new Error(`Disposable Anvil reported unexpected chain ID ${chainIdBody.result}.`);

  const admin = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
  } finally {
    await admin.end();
  }

const migration = spawnSync(process.execPath, ["backend/migrate.mjs"], { cwd: root, env: process.env, encoding: "utf8" });
if (migration.status !== 0) throw new Error(`Test schema migration failed:\n${migration.stdout}\n${migration.stderr}`);

const publicClient = createPublicClient({
  chain: defineChain({
    id: 31337, name: "BountyLock integration Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  }),
  transport: http(rpcUrl),
});
const futureDeadline = async () => {
  const latest = await publicClient.getBlock();
  const wallClock = BigInt(Math.floor(Date.now() / 1000));
  return (latest.timestamp > wallClock ? latest.timestamp : wallClock) + 60n;
};
const makeWallet = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const funded = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setBalance", params: [account.address, "0x3635c9adc5dea00000"] }),
  });
  const result = await funded.json();
  const balance = await publicClient.getBalance({ address: account.address });
  if (result.error || balance < parseEther("1000")) throw new Error(`Could not fund isolated test wallet ${account.address}: ${JSON.stringify(result.error)}`);
  return { account, client: createWalletClient({ account, chain: publicClient.chain, transport: http(rpcUrl) }) };
};
const owner = await makeWallet();
const reviewer1 = await makeWallet();
const reviewer2 = await makeWallet();
const reviewer3 = await makeWallet();
const researcher = await makeWallet();
const stranger = await makeWallet();
const localArtifact = async (file) => JSON.parse(await readFile(resolve(root, file), "utf8"));
let escrowArtifact;
let tokenArtifact;
try {
  [escrowArtifact, tokenArtifact] = await Promise.all([
    localArtifact("contracts/out/BountyLock.sol/BountyLock.json"),
    localArtifact("contracts/out/LocalRewardToken.sol/LocalRewardToken.json"),
  ]);
} catch {
  const build = spawnSync("forge", ["build", "--root", "contracts"], { cwd: root, encoding: "utf8" });
  if (build.status !== 0) throw new Error(`Foundry artifact build failed:\n${build.stdout}\n${build.stderr}`);
  [escrowArtifact, tokenArtifact] = await Promise.all([
    localArtifact("contracts/out/BountyLock.sol/BountyLock.json"),
    localArtifact("contracts/out/LocalRewardToken.sol/LocalRewardToken.json"),
  ]);
}
const tokenHash = await owner.client.deployContract({
  abi: tokenArtifact.abi,
  bytecode: tokenArtifact.bytecode.object,
  args: [owner.account.address, parseEther("1000000")],
});
const tokenReceipt = await publicClient.waitForTransactionReceipt({ hash: tokenHash, timeout: 30_000 });
assert.equal(tokenReceipt.status, "success");
const tokenAddress = tokenReceipt.contractAddress;
const escrowHash = await owner.client.deployContract({
  abi: escrowArtifact.abi,
  bytecode: escrowArtifact.bytecode.object,
  args: [tokenAddress],
});
const escrowReceipt = await publicClient.waitForTransactionReceipt({ hash: escrowHash, timeout: 30_000 });
assert.equal(escrowReceipt.status, "success");
const contractAddress = escrowReceipt.contractAddress;
Object.assign(process.env, {
  BOUNTYLOCK_ADDRESS: contractAddress,
  REWARD_TOKEN_ADDRESS: tokenAddress,
  DEPLOYMENT_START_BLOCK: String(escrowReceipt.blockNumber),
});

server = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    const request = new Request(`${origin}${incoming.url}`, {
      method: incoming.method,
      headers,
      ...(body.length ? { body } : {}),
    });
    const result = await handleApi(request);
    outgoing.statusCode = result.status;
    for (const [name, value] of result.headers) if (name.toLowerCase() !== "set-cookie") outgoing.setHeader(name, value);
    outgoing.setHeader("Set-Cookie", result.headers.getSetCookie());
    outgoing.end(Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    outgoing.statusCode = 500;
    outgoing.end(String(error));
  }
});
await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
origin = `http://127.0.0.1:${server.address().port}`;
process.env.APP_ORIGIN = origin;

const baseRequest = async (path, { method = "GET", body, form, auth, originHeader = origin, csrf = true } = {}) => {
  const headers = new Headers();
  if (originHeader) headers.set("origin", originHeader);
  if (auth) {
    headers.set("cookie", `bl_session=${auth.session}; bl_csrf=${auth.csrf}`);
    if (csrf && !["GET", "HEAD"].includes(method)) headers.set("x-csrf-token", auth.csrf);
  }
  let requestBody;
  if (form) requestBody = form;
  else if (body !== undefined) {
    headers.set("content-type", "application/json");
    requestBody = JSON.stringify(body);
  }
  const options = { method, headers };
  if (requestBody !== undefined) options.body = requestBody;
  const response = await fetch(`${origin}${path}`, options);
  let parsed;
  if ((response.headers.get("content-type") ?? "").includes("application/json")) parsed = await response.json();
  else parsed = Buffer.from(await response.arrayBuffer());
  return { response, body: parsed };
};

const login = async (wallet) => {
  const challenge = await baseRequest("/api/auth/challenge", {
    method: "POST", body: { address: wallet.account.address, chainId: 31337 },
  });
  assert.equal(challenge.response.status, 200, JSON.stringify(challenge.body));
  assert.equal(challenge.response.headers.get("cache-control"), "no-store");
  assert.equal(typeof challenge.body.nonce, "string");
  assert.ok(challenge.body.nonce.length > 0);
  assert.equal(typeof challenge.body.message, "string");
  assert.ok(challenge.body.message.length > 0);
  const signature = await wallet.account.signMessage({ message: challenge.body.message });
  const verified = await baseRequest("/api/auth/verify", { method: "POST", body: { nonce: challenge.body.nonce, signature } });
  assert.equal(verified.response.status, 200, JSON.stringify(verified.body));
  const cookiePairs = verified.response.headers.getSetCookie().map((line) => line.split(";", 1)[0]);
  const jar = Object.fromEntries(cookiePairs.map((pair) => { const index = pair.indexOf("="); return [pair.slice(0, index), decodeURIComponent(pair.slice(index + 1))]; }));
  assert.ok(jar.bl_session && jar.bl_csrf, "login must set session and CSRF cookies");
  assert.match(verified.response.headers.getSetCookie().find((line) => line.startsWith("bl_session="), "") ?? "", /HttpOnly/);
  return { session: jar.bl_session, csrf: jar.bl_csrf, address: wallet.account.address, nonce: challenge.body.nonce, signature };
};

const sendPrepared = async (wallet, transaction) => {
  const hash = await wallet.client.sendTransaction({
    to: transaction.to,
    data: transaction.data,
    value: BigInt(transaction.value ?? "0x0"),
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
  assert.equal(receipt.status, "success");
  return receipt;
};
const runSync = () => {
  const run = spawnSync(process.execPath, ["backend/sync.mjs"], { cwd: root, env: process.env, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`Event synchronization failed:\n${run.stdout}\n${run.stderr}`);
  return JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
};
const assertReverts = async (wallet, transaction) => {
  await assert.rejects(() => wallet.client.sendTransaction({
    to: transaction.to, data: transaction.data, value: BigInt(transaction.value ?? "0x0"),
  }));
};

let projectId;
let reportId;
let attachmentId;
let counts = { auth: 0, privacy: 0, attachments: 0, chainActions: 0, syncRestarts: 0 };
  const ownerAuth = await login(owner);
  const reviewer1Auth = await login(reviewer1);
  const reviewer2Auth = await login(reviewer2);
  await login(reviewer3);
  const researcherAuth = await login(researcher);
  const strangerAuth = await login(stranger);
  assert.equal((await baseRequest("/api/sync", { method: "POST" })).response.status, 401, "on-demand synchronization requires an authenticated session");

  const challengeRequest = await baseRequest("/api/auth/challenge", { method: "POST", body: { address: researcher.account.address, chainId: 31337 } });
  const expiredSignature = await researcher.account.signMessage({ message: challengeRequest.body.message });
  await db().query("UPDATE auth_challenges SET expires_at = now() - interval '1 second' WHERE nonce_hash = $1", [sha256(challengeRequest.body.nonce)]);
  const expired = await baseRequest("/api/auth/verify", { method: "POST", body: { nonce: challengeRequest.body.nonce, signature: expiredSignature } });
  assert.equal(expired.response.status, 401);
  const replayed = await baseRequest("/api/auth/verify", { method: "POST", body: { nonce: researcherAuth.nonce, signature: researcherAuth.signature } });
  assert.equal(replayed.response.status, 401);
  const badChallenge = await baseRequest("/api/auth/challenge", { method: "POST", body: { address: researcher.account.address, chainId: 31337 } });
  const badSignature = await owner.account.signMessage({ message: badChallenge.body.message });
  assert.equal((await baseRequest("/api/auth/verify", { method: "POST", body: { nonce: badChallenge.body.nonce, signature: badSignature } })).response.status, 401);
  assert.equal((await baseRequest("/api/auth/challenge", { method: "POST", originHeader: "https://attacker.invalid", body: { address: owner.account.address, chainId: 31337 } })).response.status, 403);
  assert.equal((await baseRequest("/api/projects/prepare", { method: "POST", auth: ownerAuth, csrf: false, body: { projectId: `0x${"01".repeat(32)}`, reviewers: [] } })).response.status, 403);
  assert.equal((await baseRequest("/api/projects", { method: "POST", auth: ownerAuth, originHeader: "https://attacker.invalid", body: {} })).response.status, 403);
  const unminedRegistration = await baseRequest("/api/projects", {
    method: "POST", auth: ownerAuth,
    body: { projectId: `0x${"02".repeat(32)}`, reviewers: [reviewer1.account.address, reviewer2.account.address, reviewer3.account.address], title: "Not confirmed", conditions: {}, txHash: `0x${"11".repeat(32)}` },
  });
  assert.equal(unminedRegistration.response.status, 400);
  assert.equal((await baseRequest("/api/auth/session", { auth: ownerAuth })).response.status, 200);
  const logoutAuth = await login(stranger);
  assert.equal((await baseRequest("/api/auth/logout", { method: "POST", auth: logoutAuth })).response.status, 200);
  assert.equal((await baseRequest("/api/auth/session", { auth: logoutAuth })).response.status, 401);
  counts.auth = 9;

  const reviewers = [reviewer1.account.address, reviewer2.account.address, reviewer3.account.address];
  projectId = keccak256(toHex(`project-${randomBytes(8).toString("hex")}`));
  const preparedProject = await baseRequest("/api/projects/prepare", {
    method: "POST", auth: ownerAuth, body: { projectId, reviewers },
  });
  assert.equal(preparedProject.response.status, 200, JSON.stringify(preparedProject.body));
  const createReceipt = await sendPrepared(owner, preparedProject.body.transaction);
  const registered = await baseRequest("/api/projects", {
    method: "POST", auth: ownerAuth,
    body: {
      projectId, reviewers, title: "Private integration project",
      description: "Local HTTP and chain integration.",
      conditions: { severity: ["high", "critical"] },
      txHash: createReceipt.transactionHash,
    },
  });
  assert.equal(registered.response.status, 201, JSON.stringify(registered.body));
  assert.equal(registered.body.project.owner, owner.account.address);
  assert.deepEqual(registered.body.project.reviewers.map((value) => value.toLowerCase()), reviewers.map((value) => value.toLowerCase()));
  const recoveredRegistration = await baseRequest("/api/projects", {
    method: "POST", auth: ownerAuth,
    body: {
      projectId, reviewers, title: "Private integration project",
      description: "Local HTTP and chain integration.",
      conditions: { severity: ["high", "critical"] },
      txHash: createReceipt.transactionHash,
    },
  });
  assert.equal(recoveredRegistration.response.status, 200, JSON.stringify(recoveredRegistration.body));
  assert.equal(recoveredRegistration.body.project.id, projectId);
  const concurrentSync = await Promise.all([
    baseRequest("/api/sync", { method: "POST", auth: ownerAuth }),
    baseRequest("/api/sync", { method: "POST", auth: ownerAuth }),
  ]);
  assert.deepEqual(concurrentSync.map((result) => result.response.status), [200, 200]);
  await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_mine", params: [] }) });
  const anonymousBoard = await baseRequest("/api/board");
  assert.equal(anonymousBoard.response.status, 200, `Signed-out visitors must read the board while the projection lags: ${JSON.stringify(anonymousBoard.body)}`);
  assert.ok(!anonymousBoard.body.projects.some((project) => project.id === projectId), "Private projects must stay off the public board.");
  assert.equal(concurrentSync[0].body.cursor, concurrentSync[1].body.cursor, "concurrent API sync calls must finish on the same canonical cursor");
  runSync();
  const removedProjectCatalog = await baseRequest("/api/projects/discover", { auth: researcherAuth });
  assert.equal(removedProjectCatalog.response.status, 404, "project discovery must not enumerate projects");
  const editedProject = await baseRequest(`/api/projects/${projectId}`, {
    method: "PATCH", auth: ownerAuth,
    body: { title: "Edited integration project", description: "Updated only by the owner.", conditions: { severity: ["critical"] } },
  });
  assert.equal(editedProject.response.status, 200, JSON.stringify(editedProject.body));
  assert.equal(editedProject.body.project.title, "Edited integration project");
  assert.deepEqual(editedProject.body.project.conditions, { severity: ["critical"] });
  assert.equal((await baseRequest(`/api/projects/${projectId}`, {
    method: "PATCH", auth: reviewer1Auth, body: { title: "Reviewer overwrite" },
  })).response.status, 403, "only the project owner can edit metadata");

  const externalProjectId = keccak256(toHex(`external-project-${randomBytes(8).toString("hex")}`));
  const externalCreation = await sendPrepared(stranger, {
    to: contractAddress,
    data: encodeFunctionData({ abi: bountyLockAbi, functionName: "createProject", args: [externalProjectId, reviewers, 2] }),
  });
  const externalSync = spawnSync(process.execPath, ["backend/sync.mjs"], { cwd: root, env: process.env, encoding: "utf8" });
  assert.equal(externalSync.status, 0, `Unassociated ProjectCreated sync failed (status=${externalSync.status}):\n${externalSync.stdout}\n${externalSync.stderr}`);
  const externalAudit = await db().query(
    "SELECT event_name, payload, projection_status FROM chain_events WHERE tx_hash = $1",
    [externalCreation.transactionHash.toLowerCase()],
  );
  assert.equal(externalAudit.rowCount, 1);
  assert.equal(externalAudit.rows[0].event_name, "ProjectCreated");
  assert.equal(externalAudit.rows[0].payload.projectId.toLowerCase(), externalProjectId.toLowerCase());
  assert.equal(externalAudit.rows[0].projection_status, "unassociated");
  const registeredExternal = await baseRequest("/api/projects", {
    method: "POST", auth: strangerAuth,
    body: {
      projectId: externalProjectId, reviewers, title: "Late registered project",
      description: "", conditions: {}, txHash: externalCreation.transactionHash,
    },
  });
  assert.equal(registeredExternal.response.status, 201, JSON.stringify(registeredExternal.body));
  const associatedExternal = await db().query("SELECT projection_status FROM chain_events WHERE tx_hash = $1", [externalCreation.transactionHash.toLowerCase()]);
  assert.equal(associatedExternal.rows[0].projection_status, "applied", "verified late registration associates the earlier creation event");
  const externalFunding = parseEther("1");
  await sendPrepared(owner, {
    to: tokenAddress,
    data: encodeFunctionData({ abi: tokenArtifact.abi, functionName: "transfer", args: [stranger.account.address, externalFunding] }),
  });
  await sendPrepared(stranger, {
    to: tokenAddress,
    data: encodeFunctionData({ abi: tokenArtifact.abi, functionName: "approve", args: [contractAddress, externalFunding] }),
  });
  await sendPrepared(stranger, {
    to: contractAddress,
    data: encodeFunctionData({ abi: bountyLockAbi, functionName: "depositProjectFunds", args: [externalProjectId, externalFunding] }),
  });
  runSync();
  const externalReportId = keccak256(toHex(`unassociated-report-${randomBytes(8).toString("hex")}`));
  const externalAcceptance = await sendPrepared(stranger, {
    to: contractAddress,
    data: encodeFunctionData({
      abi: bountyLockAbi, functionName: "acceptReportAndReserve",
      args: [externalProjectId, externalReportId, researcher.account.address, keccak256(toHex("external report digest")), 1n, await futureDeadline()],
    }),
  });
  const unassociatedReportSync = spawnSync(process.execPath, ["backend/sync.mjs"], { cwd: root, env: process.env, encoding: "utf8" });
  assert.equal(unassociatedReportSync.status, 0, `Unassociated ReportAccepted sync failed (status=${unassociatedReportSync.status}):\n${unassociatedReportSync.stdout}\n${unassociatedReportSync.stderr}`);
  const unassociatedReportAudit = await db().query(
    "SELECT event_name, projection_status FROM chain_events WHERE tx_hash = $1",
    [externalAcceptance.transactionHash.toLowerCase()],
  );
  assert.equal(unassociatedReportAudit.rowCount, 1);
  assert.equal(unassociatedReportAudit.rows[0].event_name, "ReportAccepted");
  assert.equal(unassociatedReportAudit.rows[0].projection_status, "unassociated");
  assert.equal((await db().query("SELECT 1 FROM reports WHERE report_id = $1", [Buffer.from(externalReportId.slice(2), "hex")])).rowCount, 0);
  const externalProjectRead = await baseRequest(`/api/projects/${externalProjectId}`, { auth: strangerAuth });
  assert.equal(externalProjectRead.response.status, 200, JSON.stringify(externalProjectRead.body));
  assert.equal(externalProjectRead.body.project.availableBalance, (externalFunding - 1n).toString());
  assert.equal(externalProjectRead.body.project.reservedBalance, "1");
  const registeredProjectRead = await baseRequest(`/api/projects/${projectId}`, { auth: ownerAuth });
  assert.equal(registeredProjectRead.response.status, 200, JSON.stringify(registeredProjectRead.body));

  const notListed = await baseRequest("/api/projects", { auth: strangerAuth });
  assert.equal(notListed.response.status, 200);
  assert.equal(notListed.body.projects.some((p) => p.id === projectId), false);
  assert.equal((await baseRequest(`/api/projects/${projectId}`, { auth: strangerAuth })).response.status, 404);
  assert.equal((await baseRequest(`/api/projects/${projectId}/transactions/deposit`, {
    method: "POST", auth: reviewer1Auth, body: { amount: "1" },
  })).response.status, 403);

  const funding = parseEther("1000").toString();
  const deposit = await baseRequest(`/api/projects/${projectId}/transactions/deposit`, { method: "POST", auth: ownerAuth, body: { amount: funding } });
  assert.equal(deposit.response.status, 200, JSON.stringify(deposit.body));
  await sendPrepared(owner, deposit.body.approvalTransaction);
  await sendPrepared(owner, deposit.body.escrowTransaction);
  runSync();
  counts.chainActions++;

  const beforeSubmit = await publicClient.readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "getProject", args: [projectId] });
  const submitted = await baseRequest(`/api/projects/${projectId}/reports`, {
    method: "POST", auth: researcherAuth, body: { title: "Private report", text: "Confidential vulnerability details and reproduction steps." },
  });
  assert.equal(submitted.response.status, 201, JSON.stringify(submitted.body));
  reportId = submitted.body.report.id;
  const recoveredSubmission = await baseRequest(`/api/projects/${projectId}/reports`, {
    method: "POST", auth: researcherAuth,
    body: { reportId, title: "Private report", text: "Confidential vulnerability details and reproduction steps." },
  });
  assert.equal(recoveredSubmission.response.status, 200, JSON.stringify(recoveredSubmission.body));
  assert.equal(recoveredSubmission.body.report.id, reportId);
  assert.equal((await db().query("SELECT count(*)::integer AS count FROM reports WHERE report_id = $1", [Buffer.from(reportId.slice(2), "hex")])).rows[0].count, 1, "retry with the same identifier must not duplicate a private report");
  runSync();
  const afterSubmit = await publicClient.readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "getProject", args: [projectId] });
  assert.equal(afterSubmit.availableBalance, beforeSubmit.availableBalance);
  assert.equal(afterSubmit.reservedBalance, 0n, "report submission must not lock escrow funds");
  assert.equal((await baseRequest(`/api/reports/${reportId}`, { auth: researcherAuth })).body.report.status, "submitted");
  assert.equal((await baseRequest(`/api/reports/${reportId}`, { auth: ownerAuth })).response.status, 200);
  assert.equal((await baseRequest(`/api/reports/${reportId}`, { auth: reviewer2Auth })).response.status, 200);
  assert.equal((await baseRequest(`/api/reports/${reportId}`, { auth: strangerAuth })).response.status, 404);
  assert.equal((await baseRequest(`/api/projects/${projectId}/reports`, { auth: strangerAuth })).response.status, 404);
  assert.equal((await baseRequest(`/api/projects/${projectId}/reports`, { auth: researcherAuth })).body.reports.length, 1);
  const researcherProjects = await baseRequest("/api/projects", { auth: researcherAuth });
  assert.equal(researcherProjects.body.projects.find((p) => p.id === projectId).availableBalance, null, "report authors must not receive project treasury values");
  assert.equal((await baseRequest(`/api/projects/${projectId}/reports?query=Private%20report`, { auth: ownerAuth })).body.reports.length, 1);
  const searchedReportText = await baseRequest(`/api/projects/${projectId}/reports?query=Confidential%20vulnerability`, { auth: ownerAuth });
  assert.equal(searchedReportText.body.reports.length, 1, "authorized search matches confidential report text server-side");
  assert.equal("text" in searchedReportText.body.reports[0], false, "search returns an authorized summary, not the matched private text");
  assert.equal((await baseRequest(`/api/projects/${projectId}/reports?query=%25`, { auth: ownerAuth })).body.reports.length, 0, "search wildcards are matched literally");
  counts.privacy = 6;

  const attachmentBytes = Buffer.from("private attachment bytes");
  const attachmentFilename = "비공개-파일.txt";
  const form = new FormData();
  form.set("file", new Blob([attachmentBytes], { type: "text/plain" }), attachmentFilename);
  const uploaded = await baseRequest(`/api/reports/${reportId}/attachments`, { method: "POST", auth: researcherAuth, form });
  assert.equal(uploaded.response.status, 201, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.filename, attachmentFilename);
  attachmentId = uploaded.body.id;
  const file = await baseRequest(`/api/reports/${reportId}/attachments/${attachmentId}`, { auth: reviewer1Auth });
  assert.equal(file.response.status, 200);
  assert.equal(file.body.toString(), attachmentBytes.toString());
  assert.equal(
    createHash("sha256").update(file.body).digest("hex"),
    createHash("sha256").update(attachmentBytes).digest("hex"),
  );
  assert.equal(
    file.response.headers.get("content-disposition"),
    "attachment; filename=\"___-__.txt\"; filename*=UTF-8''%EB%B9%84%EA%B3%B5%EA%B0%9C-%ED%8C%8C%EC%9D%BC.txt",
  );
  assert.equal(file.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await baseRequest(`/api/reports/${reportId}/attachments/${attachmentId}`, { auth: strangerAuth })).response.status, 404);
  counts.attachments = 3;

  const amountPaid = parseEther("50").toString();
  const acceptedDeadline = await futureDeadline();
  const acceptance = await baseRequest(`/api/reports/${reportId}/transactions/accept`, {
    method: "POST", auth: ownerAuth, body: { amount: amountPaid, deadline: acceptedDeadline.toString() },
  });
  assert.equal(acceptance.response.status, 200, JSON.stringify(acceptance.body));
  const acceptReceipt = await sendPrepared(owner, acceptance.body.transaction);
  runSync();
  assert.equal((await baseRequest(`/api/reports/${reportId}`, { auth: ownerAuth })).body.report.agreedAmount, amountPaid);
  assert.equal((await baseRequest(`/api/reports/${reportId}`, { auth: ownerAuth })).body.report.status, "pending");
  assert.equal((await baseRequest(`/api/reports/${reportId}/transactions/accept`, {
    method: "POST", auth: ownerAuth, body: { amount: amountPaid, deadline: acceptedDeadline.toString() },
  })).response.status, 409);
  const duplicateAcceptanceData = acceptance.body.transaction.data;
  await assertReverts(owner, { to: contractAddress, data: duplicateAcceptanceData });
  for (const wallet of [reviewer1, reviewer2]) {
    const vote = await baseRequest(`/api/reports/${reportId}/transactions/vote`, {
      method: "POST", auth: wallet === reviewer1 ? reviewer1Auth : reviewer2Auth, body: { approved: true },
    });
    assert.equal(vote.response.status, 200, JSON.stringify(vote.body));
    await sendPrepared(wallet, vote.body.transaction);
    runSync();
  }
  const balanceAfterPay = await publicClient.readContract({ address: tokenAddress, abi: tokenArtifact.abi, functionName: "balanceOf", args: [researcher.account.address] });
  assert.equal(balanceAfterPay, BigInt(amountPaid));
  const paid = await baseRequest(`/api/reports/${reportId}`, { auth: researcherAuth });
  assert.equal(paid.body.report.status, "paid");
  const history = await baseRequest(`/api/reports/${reportId}/history`, { auth: researcherAuth });
  assert.equal(history.response.status, 200);
  assert.deepEqual(history.body.history.map((entry) => entry.event), ["ReportAccepted", "VoteCast", "VoteCast", "ReportSettled"]);
  const duplicateVote = await baseRequest(`/api/reports/${reportId}/transactions/vote`, { method: "POST", auth: reviewer1Auth, body: { approved: true } });
  assert.equal(duplicateVote.response.status, 409, "settled report votes are not exposed as valid actions");
  assert.ok(acceptReceipt.blockNumber > 0n);
  counts.chainActions += 4;

  const rejectedSubmission = await baseRequest(`/api/projects/${projectId}/reports`, {
    method: "POST", auth: researcherAuth, body: { title: "Rejected report", text: "Private rejected report body." },
  });
  assert.equal(rejectedSubmission.response.status, 201);
  const rejectedId = rejectedSubmission.body.report.id;
  const rejectedDeadline = await futureDeadline();
  const rejectedAcceptance = await baseRequest(`/api/reports/${rejectedId}/transactions/accept`, {
    method: "POST", auth: ownerAuth, body: { amount: parseEther("20").toString(), deadline: rejectedDeadline.toString() },
  });
  assert.equal(rejectedAcceptance.response.status, 200);
  await sendPrepared(owner, rejectedAcceptance.body.transaction);
  runSync();
  for (const wallet of [reviewer1, reviewer2]) {
    const vote = await baseRequest(`/api/reports/${rejectedId}/transactions/vote`, {
      method: "POST", auth: wallet === reviewer1 ? reviewer1Auth : reviewer2Auth, body: { approved: false },
    });
    assert.equal(vote.response.status, 200);
    await sendPrepared(wallet, vote.body.transaction);
    runSync();
  }
  const rejected = await baseRequest(`/api/reports/${rejectedId}`, { auth: researcherAuth });
  assert.equal(rejected.body.report.status, "rejected");
  assert.equal(rejected.body.report.approvals, 0);
  assert.equal(rejected.body.report.rejections, 2);

  const timedSubmission = await baseRequest(`/api/projects/${projectId}/reports`, {
    method: "POST", auth: researcherAuth, body: { title: "Timed report", text: "A report whose deadline passes without votes." },
  });
  assert.equal(timedSubmission.response.status, 201);
  const timedId = timedSubmission.body.report.id;
  const timeoutDeadline = await futureDeadline();
  const timedAcceptance = await baseRequest(`/api/reports/${timedId}/transactions/accept`, {
    method: "POST", auth: ownerAuth, body: { amount: parseEther("40").toString(), deadline: timeoutDeadline.toString() },
  });
  assert.equal(timedAcceptance.response.status, 200);
  await sendPrepared(owner, timedAcceptance.body.transaction);
  runSync();
  const primedTimedReport = await baseRequest(`/api/reports/${timedId}`, { auth: researcherAuth });
  assert.equal(primedTimedReport.response.status, 200, JSON.stringify(primedTimedReport.body));
  assert.equal(primedTimedReport.body.report.status, "pending");
  const advance = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_increaseTime", params: [120] }),
  });
  assert.equal((await advance.json()).error, undefined);
  const mine = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_mine", params: [] }),
  });
  assert.equal((await mine.json()).error, undefined);
  const expectedEmptyBlockHead = await publicClient.getBlockNumber({ cacheTime: 0 });
  const emptyBlockSync = await baseRequest("/api/sync", { method: "POST", auth: ownerAuth });
  assert.equal(emptyBlockSync.response.status, 200, JSON.stringify(emptyBlockSync.body));
  assert.equal(emptyBlockSync.body.events, 0, "empty mined blocks must not invent contract events");
  assert.equal(emptyBlockSync.body.latestBlock, expectedEmptyBlockHead.toString());
  assert.equal(emptyBlockSync.body.cursor, expectedEmptyBlockHead.toString(), "API sync must advance the durable cursor over empty mined blocks");
  const timedReportAfterEmptySync = await baseRequest(`/api/reports/${timedId}`, { auth: researcherAuth });
  assert.equal(timedReportAfterEmptySync.response.status, 200, JSON.stringify(timedReportAfterEmptySync.body));
  assert.equal(timedReportAfterEmptySync.body.report.status, "pending");
  const projectState = await publicClient.readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "getProject", args: [projectId] });
  const timedReportState = await publicClient.readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "getReport", args: [projectId, timedId] });
  assert.equal(timedReportState.status, 1);
  assert.equal(projectState.reservedBalance, parseEther("40"));
  assert.equal(projectState.availableBalance, parseEther("910"));
  assert.equal(projectState.availableBalance + projectState.reservedBalance, parseEther("950"));
  const lockedWithdrawal = encodeFunctionData({ abi: bountyLockAbi, functionName: "withdrawAvailable", args: [projectId, projectState.availableBalance + 1n] });
  await assertReverts(owner, { to: contractAddress, data: lockedWithdrawal });
  const unauthorizedDeposit = encodeFunctionData({ abi: bountyLockAbi, functionName: "depositProjectFunds", args: [projectId, 1n] });
  await assertReverts(reviewer3, { to: contractAddress, data: unauthorizedDeposit });
  counts.chainActions += 4;

  const mismatchedSubmission = await baseRequest(`/api/projects/${projectId}/reports`, {
    method: "POST", auth: researcherAuth,
    body: { title: "Mismatched digest", text: "This private report must not be associated with a different on-chain digest." },
  });
  assert.equal(mismatchedSubmission.response.status, 201, JSON.stringify(mismatchedSubmission.body));
  const mismatchedReportId = mismatchedSubmission.body.report.id;
  const mismatchedAcceptance = await sendPrepared(owner, {
    to: contractAddress,
    data: encodeFunctionData({
      abi: bountyLockAbi, functionName: "acceptReportAndReserve",
      args: [projectId, mismatchedReportId, researcher.account.address, keccak256(toHex("different private digest")), 1n, await futureDeadline()],
    }),
  });
  runSync();
  const mismatchAudit = await db().query(
    "SELECT event_name, projection_status, projection_error FROM chain_events WHERE tx_hash = $1",
    [mismatchedAcceptance.transactionHash.toLowerCase()],
  );
  assert.equal(mismatchAudit.rows[0].event_name, "ReportAccepted");
  assert.equal(mismatchAudit.rows[0].projection_status, "quarantined");
  assert.match(mismatchAudit.rows[0].projection_error, /digest does not match/);
  const mismatchedReport = await baseRequest(`/api/reports/${mismatchedReportId}`, { auth: researcherAuth });
  assert.equal(mismatchedReport.response.status, 200, JSON.stringify(mismatchedReport.body));
  assert.equal(mismatchedReport.body.report.status, "submitted");
  assert.equal(mismatchedReport.body.report.agreedAmount, null);

  const captureProjection = async () => {
    const [events, projects, reports, votes] = await Promise.all([
      db().query("SELECT tx_hash, log_index, event_name, payload, projection_status, projection_error FROM chain_events ORDER BY block_number, log_index"),
      db().query("SELECT project_id, available_balance::text, reserved_balance::text, chain_exists FROM projects ORDER BY project_id"),
      db().query("SELECT project_id, report_id, status, agreed_amount::text, on_chain_amount::text, deadline, approvals, rejections FROM reports ORDER BY project_id, report_id"),
      db().query("SELECT project_id, report_id, reviewer, approved, tx_hash, log_index FROM report_votes ORDER BY project_id, report_id, reviewer"),
    ]);
    const history = [];
    for (const id of [reportId, rejectedId, timedId, mismatchedReportId]) {
      const result = await baseRequest(`/api/reports/${id}/history`, { auth: researcherAuth });
      assert.equal(result.response.status, 200, JSON.stringify(result.body));
      history.push(result.body.history);
    }
    return { events: events.rows, projects: projects.rows, reports: reports.rows, votes: votes.rows, history };
  };
  const beforeReplay = await captureProjection();
  const cursorBefore = await db().query("SELECT deployment_start_block, last_processed_block FROM chain_sync_cursors");
  const rewindBlock = BigInt(cursorBefore.rows[0].deployment_start_block) - 1n;
  const rewindHash = rewindBlock === 0n ? `0x${"00".repeat(32)}` : (await publicClient.getBlock({ blockNumber: rewindBlock })).hash;
  await db().query(
    "UPDATE chain_sync_cursors SET last_processed_block = $3, last_block_hash = $4, reset_detected = false WHERE chain_id = $1 AND contract_address = $2",
    [31337, contractAddress.toLowerCase(), rewindBlock.toString(), rewindHash.toLowerCase()],
  );
  process.env.SYNC_BLOCK_RANGE = "2";
  const replayResult = runSync();
  process.env.SYNC_BLOCK_RANGE = "30";
  const afterReplay = await captureProjection();
  const cursorAfter = await db().query("SELECT last_processed_block FROM chain_sync_cursors");
  assert.ok(replayResult.events > 0, "rewound cursor must replay existing canonical logs");
  assert.ok(replayResult.batches > 1, "rewound cursor must replay existing logs across multiple small batches");
  assert.deepEqual(afterReplay, beforeReplay, "replay must preserve events, votes, history, report status, and project balances");
  assert.equal(cursorAfter.rows[0].last_processed_block, replayResult.latestBlock);
  assert.equal(cursorAfter.rows[0].last_processed_block, cursorBefore.rows[0].last_processed_block, "replay must restore the cursor to its pre-rewind head");
  assert.equal(replayResult.resetDetected, false);
  const syncedProject = await baseRequest(`/api/projects/${projectId}`, { auth: ownerAuth });
  assert.equal(syncedProject.response.status, 200, JSON.stringify(syncedProject.body));
  assert.equal(syncedProject.body.project.reservedBalance, (parseEther("40") + 1n).toString());
  await db().query(
    "UPDATE chain_sync_cursors SET last_block_hash = $3 WHERE chain_id = $1 AND contract_address = $2",
    [31337, contractAddress.toLowerCase(), `0x${"00".repeat(32)}`],
  );
  const mismatchSync = spawnSync(process.execPath, ["backend/sync.mjs"], { cwd: root, env: process.env, encoding: "utf8" });
  assert.notEqual(mismatchSync.status, 0, "a cursor hash mismatch must halt synchronization");
  assert.match(mismatchSync.stderr, /block hash changed|block-hash mismatch/i);
  assert.equal((await baseRequest(`/api/projects/${projectId}`, { auth: ownerAuth })).response.status, 503, "stale chain projections must not be served as current");
  counts.syncRestarts = 3;
  console.log(JSON.stringify({ status: "passed", schema, contractAddress, tokenAddress, projectId, reportId, attachmentId, replayedEvents: replayResult.events, replayedBatches: replayResult.batches, cursor: cursorAfter.rows[0].last_processed_block, mismatchDetected: true, emptyBlocksAdvanced: true, assertions: counts }));
} finally {
  try {
    if (server?.listening) await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
    await closeDb();
    await rm(storageDir, { recursive: true, force: true });
    if (schemaCreated) {
      const cleanup = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP SCHEMA "${schema}" CASCADE`);
        schemaCreated = false;
      } finally {
        await cleanup.end();
      }
    }
  } finally {
    if (anvil?.pid && anvil.exitCode === null && anvil.signalCode === null) {
      const closed = new Promise((resolveClose) => anvil.once("close", resolveClose));
      anvil.kill("SIGTERM");
      const forceKill = setTimeout(() => anvil.kill("SIGKILL"), 3000);
      const stopped = await Promise.race([
        closed.then(() => true),
        new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), 5000)),
      ]);
      clearTimeout(forceKill);
      if (!stopped) {
        console.error(`Disposable Anvil process ${anvil.pid} did not stop.`);
        process.exitCode = 1;
      }
    }
    console.log(JSON.stringify({
      status: "cleanup",
      anvilPid: anvil?.pid ?? null,
      anvilExitCode: anvil?.exitCode ?? null,
      anvilSignal: anvil?.signalCode ?? null,
      anvilStopped: !anvil?.pid || anvil.exitCode !== null || anvil.signalCode !== null,
      rpcUrl,
      schema,
      schemaDropped: !schemaCreated,
    }));
  }
}
