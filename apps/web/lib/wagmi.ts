import { defineChain, http, type Address } from "viem";
import { createConfig } from "wagmi";
import { injected } from "wagmi/connectors";

export type RuntimeConfig = {
  chainId: number;
  rpcUrl: string;
  bountyLockAddress: Address;
  token: {
    address: Address;
    symbol: string;
    decimals: number;
  };
};

export function createWagmiConfig(settings: RuntimeConfig) {
  const runtimeChain = defineChain({
    id: settings.chainId,
    name: `BountyLock ${settings.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [settings.rpcUrl] } },
    testnet: true,
  });

  return createConfig({
    chains: [runtimeChain],
    connectors: [injected()],
    transports: { [runtimeChain.id]: http(settings.rpcUrl) },
  });
}
