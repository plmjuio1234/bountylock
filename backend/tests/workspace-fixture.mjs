import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { access, copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";
import { createPublicClient, createWalletClient, defineChain, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const root = resolve(".");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for the isolated workspace fixture.");

const schema = `bl_ui_${process.pid}_${randomBytes(4).toString("hex")}`;
const databaseApplicationName = `${schema}_ui_fixture`;
const appDatabaseUrl = new URL(databaseUrl);
appDatabaseUrl.searchParams.set("application_name", databaseApplicationName);
const storageDir = resolve(root, ".data/ui-test", schema);
const appDirectory = resolve(root, "apps/web");
const nextDistDir = `.next-ui-test-${process.pid}-${randomBytes(4).toString("hex")}`;
const nextBuildPath = resolve(appDirectory, nextDistDir);
const nextTsconfigName = `tsconfig-ui-test-${process.pid}-${randomBytes(4).toString("hex")}.json`;
const nextTsconfigPath = resolve(appDirectory, nextTsconfigName);
const nextEnvPath = resolve(appDirectory, "next-env.d.ts");
const nextBuildLockPath = resolve(root, ".data/ui-test/next-build.lock");
const { Client } = pg;
const ownerAccount = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
let admin;
let schemaCreated = false;
let anvil;
let next;
let origin;
let rpcUrl;
let cleaning;
let nextBuildLock;
let nextBuildLockReleased = null;
let nextEnvBeforeBuild = null;
let nextEnvRestored = null;

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolveExit) => child.once("exit", resolveExit));
}

async function pathAbsent(path) {
  try {
    await access(path);
    return false;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

async function acquireNextBuildLock() {
  try {
    nextBuildLock = await open(nextBuildLockPath, "wx");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const ownerText = await readFile(nextBuildLockPath, "utf8").catch((readError) => {
      if (readError.code === "ENOENT") return "";
      throw readError;
    });
    const ownerPid = Number(ownerText.trim());
    if (!Number.isSafeInteger(ownerPid) || ownerPid < 1) {
      throw new Error("The isolated Next build lock has no valid owner PID.");
    }
    try {
      process.kill(ownerPid, 0);
      throw new Error(`Another isolated Next build is active (PID ${ownerPid}); run UI scenarios sequentially.`);
    } catch (probeError) {
      if (probeError.code !== "ESRCH") throw probeError;
      await rm(nextBuildLockPath, { force: true });
      try {
        nextBuildLock = await open(nextBuildLockPath, "wx");
      } catch (acquireError) {
        if (acquireError.code === "EEXIST") {
          throw new Error("Another isolated Next build acquired the lock; retry after it completes.");
        }
        throw acquireError;
      }
    }
  }
  nextBuildLockReleased = false;
  await nextBuildLock.writeFile(`${process.pid}\n`);
}

async function releaseNextBuildLock() {
  if (!nextBuildLock) return;
  const lock = nextBuildLock;
  nextBuildLock = null;
  await lock.close();
  const ownerText = await readFile(nextBuildLockPath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (Number(ownerText.trim()) === process.pid) {
    await rm(nextBuildLockPath, { force: true });
    nextBuildLockReleased = true;
  }
}

async function restoreNextEnv() {
  if (!nextEnvBeforeBuild) return;
  const current = await readFile(nextEnvPath);
  if (current.equals(nextEnvBeforeBuild)) {
    nextEnvRestored = true;
    return;
  }
  const runRouteTypesImport = Buffer.from(`import "./${nextDistDir}/types/routes.d.ts";`);
  if (!current.includes(runRouteTypesImport)) {
    throw new Error("next-env.d.ts changed outside this isolated build; preserving the external update.");
  }
  await writeFile(nextEnvPath, nextEnvBeforeBuild);
  nextEnvRestored = true;
}

async function cleanup() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    await stopChild(next);
    await stopChild(anvil);
    await rm(storageDir, { recursive: true, force: true });
    await rm(nextBuildPath, { recursive: true, force: true });
    await rm(nextTsconfigPath, { force: true });
    await releaseNextBuildLock();
    const storageRemoved = await pathAbsent(storageDir);
    const nextBuildRemoved = await pathAbsent(nextBuildPath);
    const nextTsconfigRemoved = await pathAbsent(nextTsconfigPath);
    if (admin) {
      if (schemaCreated) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
    process.stdout.write(`${JSON.stringify({
      status: "cleanup",
      schema,
      storageDir,
      schemaDropped: schemaCreated,
      storageRemoved,
      nextBuildDir: nextBuildPath,
      nextBuildRemoved,
      nextTsconfigPath,
      nextTsconfigRemoved,
      nextEnvRestored,
      nextBuildLockPath,
      nextBuildLockReleased,
      rpcUrl,
      appOrigin: origin,
      anvilPid: anvil?.pid,
      nextStopped: !next || next.exitCode !== null,
      anvilStopped: !anvil || anvil.exitCode !== null,
    })}\n`);
  })();
  return cleaning;
}

process.once("SIGINT", () => void cleanup().finally(() => process.exit(0)));
process.once("SIGTERM", () => void cleanup().finally(() => process.exit(0)));

async function choosePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  const { port } = server.address();
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

async function startAnvil() {
  anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", "0", "--chain-id", "31337"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errorOutput = "";
  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    const lines = createInterface({ input: anvil.stdout });
    const timeout = setTimeout(() => finish(new Error(`Disposable Anvil readiness timed out. ${output}\n${errorOutput}`)), 30_000);
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      if (error) rejectReady(error);
      else resolveReady(url);
    };
    lines.on("line", (line) => {
      output += `${line}\n`;
      const listening = line.match(/Listening on (127\.0\.0\.1):(\d+)/);
      if (listening) finish(null, `http://${listening[1]}:${listening[2]}`);
    });
    anvil.stderr.on("data", (chunk) => { errorOutput += chunk.toString(); });
    anvil.once("error", (error) => finish(new Error(`Could not start disposable Anvil: ${error.message}`)));
    anvil.once("exit", (code, signal) => finish(new Error(`Disposable Anvil exited before readiness (code=${code}, signal=${signal}). ${output}\n${errorOutput}`)));
  });
}

async function deployContracts() {
  const chain = defineChain({
    id: 31337,
    name: "BountyLock isolated UI Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
  const owner = createWalletClient({ account: ownerAccount, chain, transport: http(rpcUrl) });
  const [tokenArtifact, escrowArtifact] = await Promise.all([
    readFile(resolve(root, "contracts/out/LocalRewardToken.sol/LocalRewardToken.json"), "utf8").then(JSON.parse),
    readFile(resolve(root, "contracts/out/BountyLock.sol/BountyLock.json"), "utf8").then(JSON.parse),
  ]);
  const tokenHash = await owner.deployContract({
    abi: tokenArtifact.abi,
    bytecode: tokenArtifact.bytecode.object,
    args: [ownerAccount.address, parseEther("1000000")],
  });
  const tokenReceipt = await publicClient.waitForTransactionReceipt({ hash: tokenHash, timeout: 30_000 });
  if (tokenReceipt.status !== "success" || !tokenReceipt.contractAddress) throw new Error("Local reward token deployment failed.");
  const escrowHash = await owner.deployContract({
    abi: escrowArtifact.abi,
    bytecode: escrowArtifact.bytecode.object,
    args: [tokenReceipt.contractAddress],
  });
  const escrowReceipt = await publicClient.waitForTransactionReceipt({ hash: escrowHash, timeout: 30_000 });
  if (escrowReceipt.status !== "success" || !escrowReceipt.contractAddress) throw new Error("BountyLock contract deployment failed.");
  return { tokenAddress: tokenReceipt.contractAddress, contractAddress: escrowReceipt.contractAddress, startBlock: escrowReceipt.blockNumber };
}

async function waitForProductionServer() {
  const output = [];
  const errors = [];
  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    let checkingHealth = false;
    const timeout = setTimeout(() => finish(new Error(`Next production server readiness timed out.\n${output.join("\n")}\n${errors.join("\n")}`)), 60_000);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      next.stdout.off("data", onStdout);
      next.stderr.off("data", onStderr);
      if (error) rejectReady(error);
      else resolveReady();
    };
    const verifyHealth = async () => {
      if (checkingHealth || settled) return;
      checkingHealth = true;
      try {
        const healthResponse = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(5_000) });
        if (!healthResponse.ok) throw new Error(`Health check returned HTTP ${healthResponse.status}.`);
        const health = await healthResponse.json();
        if (health.status !== "ok" || !health.services?.database?.ok || !health.services?.localChain?.ok) {
          throw new Error("Next server health did not confirm PostgreSQL and the isolated Anvil chain.");
        }
        const configResponse = await fetch(`${origin}/api/runtime-config`, { signal: AbortSignal.timeout(5_000) });
        if (!configResponse.ok) throw new Error(`Runtime configuration returned HTTP ${configResponse.status}.`);
        const body = await configResponse.json();
        if (body.chainId !== 31337 || body.rpcUrl !== rpcUrl) {
          throw new Error("Next server did not use the isolated chain configuration.");
        }
        finish();
      } catch (error) {
        finish(error);
      }
    };
    const onStdout = (chunk) => {
      const text = chunk.toString();
      output.push(text);
      process.stdout.write(`[next] ${text}`);
      if (/\bReady in\b/i.test(output.join(""))) void verifyHealth();
    };
    const onStderr = (chunk) => {
      const text = chunk.toString();
      errors.push(text);
      process.stderr.write(`[next] ${text}`);
      if (/\bReady in\b/i.test(errors.join(""))) void verifyHealth();
    };
    next.stdout.on("data", onStdout);
    next.stderr.on("data", onStderr);
    next.once("error", (error) => finish(error));
    next.once("exit", (code, signal) => finish(new Error(`Next exited before becoming ready (code=${code}, signal=${signal}).`)));
  });
}

try {
  admin = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  rpcUrl = await startAnvil();
  const accountsResponse = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_accounts", params: [] }),
  });
  const accountsBody = await accountsResponse.json();
  if (!Array.isArray(accountsBody.result) || accountsBody.result.length < 6) throw new Error("The isolated Anvil fixture did not expose six unlocked test accounts.");
  const migrationEnv = {
    ...process.env,
    DATABASE_SCHEMA: schema,
    RPC_URL: rpcUrl,
    CHAIN_ID: "31337",
    REPORT_STORAGE_DIR: storageDir,
  };
  const migration = spawnSync(process.execPath, ["backend/migrate.mjs"], { cwd: root, env: migrationEnv, encoding: "utf8" });
  if (migration.status !== 0) throw new Error(`Isolated workspace schema migration failed:\n${migration.stdout}\n${migration.stderr}`);
  const deployment = await deployContracts();
  const port = await choosePort();
  origin = `http://127.0.0.1:${port}`;
  const nextEnv = {
    ...migrationEnv,
    DATABASE_URL: appDatabaseUrl.toString(),
    APP_ORIGIN: origin,
    BOUNTYLOCK_ADDRESS: deployment.contractAddress,
    REWARD_TOKEN_ADDRESS: deployment.tokenAddress,
    DEPLOYMENT_START_BLOCK: String(deployment.startBlock),
    NODE_ENV: "production",
    NEXT_DIST_DIR: nextDistDir,
    BOUNTYLOCK_UI_TSCONFIG: nextTsconfigName,
    PORT: String(port),
  };
  await acquireNextBuildLock();
  try {
    nextEnvBeforeBuild = await readFile(nextEnvPath);
    await copyFile(resolve(appDirectory, "tsconfig.json"), nextTsconfigPath);
    process.stdout.write(`${JSON.stringify({ status: "building", nextBuildDir: nextBuildPath, nextTsconfigPath })}\n`);
    const build = spawnSync(process.execPath, [
      resolve(root, "node_modules/next/dist/bin/next"),
      "build",
    ], { cwd: appDirectory, env: nextEnv, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
    if (build.error || build.status !== 0) {
      throw new Error(`Isolated production Next build failed (status=${build.status}):\n${build.stdout}\n${build.stderr}\n${build.error?.message ?? ""}`);
    }
    process.stdout.write(`${JSON.stringify({ status: "built", nextBuildDir: nextBuildPath })}\n`);
  } finally {
    try {
      await restoreNextEnv();
    } finally {
      await releaseNextBuildLock();
    }
  }
  next = spawn(process.execPath, [
    resolve(root, "node_modules/next/dist/bin/next"),
    "start", "--hostname", "127.0.0.1", "--port", String(port),
  ], { cwd: appDirectory, env: nextEnv, stdio: ["ignore", "pipe", "pipe"] });
  await waitForProductionServer();
  process.stdout.write(`${JSON.stringify({
    status: "ready",
    origin,
    rpcUrl,
    chainId: 31337,
    databaseApplicationName,
    schema,
    storageDir,
    nextBuildDir: nextBuildPath,
    nextTsconfigPath,
    contractAddress: deployment.contractAddress,
    tokenAddress: deployment.tokenAddress,
    accounts: accountsBody.result,
  })}\n`);
} catch (error) {
  process.stderr.write(`${error.stack ?? error}\n`);
  await cleanup().catch((cleanupError) => process.stderr.write(`Fixture cleanup failed: ${cleanupError.stack ?? cleanupError}\n`));
  process.exitCode = 1;
}
