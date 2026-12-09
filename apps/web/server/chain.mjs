import { createPublicClient, defineChain, http } from "viem";
import { config } from "./config.mjs";
import { bountyLockAbi } from "./abi.mjs";

let publicClient;
export function chain() {
  const settings = config();
  return (publicClient ??= createPublicClient({
    chain: defineChain({
      id: settings.chainId,
      name: `BountyLock chain ${settings.chainId}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [settings.rpcUrl] } },
    }),
    transport: http(settings.rpcUrl, { timeout: 10_000 }),
  }));
}

export { bountyLockAbi };

export function loginMessage({ domain, address, chainId, nonce }) {
  return `BountyLock login\nDomain: ${domain}\nAddress: ${address}\nChain ID: ${chainId}\nNonce: ${nonce}`;
}

export async function verifyLogin(address, message, signature) {
  return chain().verifyMessage({ address, message, signature });
}

export async function assertConfiguredChain(client = chain()) {
  const { chainId, contractAddress, tokenAddress } = config();
  const actual = await client.getChainId();
  if (actual !== chainId) throw Object.assign(new Error(`RPC chain mismatch: expected ${chainId}, got ${actual}.`), { status: 503 });
  const actualToken = await client.readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "rewardToken" });
  if (actualToken.toLowerCase() !== tokenAddress.toLowerCase()) {
    throw Object.assign(new Error("REWARD_TOKEN_ADDRESS does not match the configured BountyLock contract."), { status: 503 });
  }
  return actual;
}
