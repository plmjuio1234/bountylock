import { Client } from "pg";
import { createPublicClient, http, toHex } from "viem";

export const runtime = "nodejs";

type ServiceStatus = {
  ok: boolean;
  detail: string;
  chainId?: string;
};

async function checkDatabase(): Promise<ServiceStatus> {
  if (!process.env.DATABASE_URL) {
    return { ok: false, detail: "DATABASE_URL is not configured." };
  }

  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 3000,
  });

  try {
    await client.connect();
    await client.query("SELECT 1");
    return { ok: true, detail: "SELECT 1 passed." };
  } catch {
    return { ok: false, detail: "Connection failed." };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function checkLocalChain(): Promise<ServiceStatus> {
  if (!process.env.RPC_URL) {
    return { ok: false, detail: "RPC_URL is not configured." };
  }

  try {
    // Public-client getChainId only reads eth_chainId; it cannot sign or send a transaction.
    const client = createPublicClient({
      transport: http(process.env.RPC_URL, {
        timeout: 3000,
        retryCount: 0,
        fetchOptions: { cache: "no-store" },
      }),
    });
    const chainId = toHex(await client.getChainId());
    if (chainId !== "0x7a69") {
      return {
        ok: false,
        detail: `Unexpected chain ID ${chainId}.`,
        chainId,
      };
    }
    return { ok: true, detail: "Anvil chain 31337 responded.", chainId };
  } catch {
    return { ok: false, detail: "RPC connection failed." };
  }
}

export async function GET() {
  const [database, localChain] = await Promise.all([checkDatabase(), checkLocalChain()]);
  const ok = database.ok && localChain.ok;

  return Response.json(
    {
      status: ok ? "ok" : "error",
      services: { database, localChain },
    },
    {
      status: ok ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
