import pg from "pg";
import { createHash, randomBytes } from "node:crypto";

const { Pool } = pg;

function databaseOptions() {
  const schema = process.env.DATABASE_SCHEMA ?? "public";
  if (!/^[a-z][a-z0-9_]{0,62}$/i.test(schema)) throw new Error("DATABASE_SCHEMA must be a PostgreSQL identifier.");
  return { connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}`, max: 8, connectionTimeoutMillis: 3000 };
}

let pool;
export function db() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured.");
  return (pool ??= new Pool(databaseOptions()));
}

export const sha256 = (value) => createHash("sha256").update(value).digest();
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const bytes32 = (hex) => Buffer.from(hex.slice(2), "hex");
export const hex32 = (value) => `0x${Buffer.from(value).toString("hex")}`;

export async function closeDb() {
  if (pool) await pool.end();
  pool = undefined;
}
