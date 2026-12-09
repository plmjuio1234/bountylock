import { getAddress } from "viem";
import { basename, dirname, isAbsolute, resolve } from "node:path";

const appDirectory = basename(process.cwd()) === "web" && basename(dirname(process.cwd())) === "apps";
const workspaceRoot = appDirectory ? resolve(process.cwd(), "../..") : process.cwd();

export function config() {
  const required = ["DATABASE_URL", "APP_ORIGIN", "RPC_URL", "CHAIN_ID", "BOUNTYLOCK_ADDRESS", "REWARD_TOKEN_ADDRESS", "DEPLOYMENT_START_BLOCK", "REPORT_STORAGE_DIR"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing server configuration: ${missing.join(", ")}`);

  let origin;
  try {
    origin = new URL(process.env.APP_ORIGIN);
  } catch {
    throw new Error("APP_ORIGIN must be a valid HTTP(S) origin.");
  }
  if (!["http:", "https:"].includes(origin.protocol) || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("APP_ORIGIN must be an HTTP(S) origin without a path.");
  }
  const chainId = Number(process.env.CHAIN_ID);
  const deploymentStartBlock = BigInt(process.env.DEPLOYMENT_START_BLOCK);
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || deploymentStartBlock < 0n) throw new Error("CHAIN_ID and DEPLOYMENT_START_BLOCK are invalid.");

  return {
    origin: origin.origin,
    domain: origin.host,
    chainId,
    deploymentStartBlock,
    rpcUrl: process.env.RPC_URL,
    contractAddress: getAddress(process.env.BOUNTYLOCK_ADDRESS.toLowerCase()),
    tokenAddress: getAddress(process.env.REWARD_TOKEN_ADDRESS.toLowerCase()),
    storageDir: isAbsolute(process.env.REPORT_STORAGE_DIR)
      ? process.env.REPORT_STORAGE_DIR
      : resolve(workspaceRoot, process.env.REPORT_STORAGE_DIR),
    challengeTtlSeconds: Number(process.env.CHALLENGE_TTL_SECONDS ?? 300),
    sessionTtlHours: Number(process.env.SESSION_TTL_HOURS ?? 24),
    maxAttachmentBytes: Number(process.env.MAX_ATTACHMENT_BYTES ?? 10_000_000),
  };
}

export function publicRpcUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("RPC_URL is not a valid public HTTP(S) endpoint.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("RPC_URL contains a path or credentials and cannot be exposed to the client.");
  }
  return url.origin;
}
