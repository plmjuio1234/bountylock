import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { closeDb, db } from "../apps/web/server/db.mjs";

const schema = process.env.DATABASE_SCHEMA ?? "public";
if (!/^[a-z][a-z0-9_]{0,62}$/i.test(schema)) throw new Error("DATABASE_SCHEMA must be a PostgreSQL identifier.");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");

const admin = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000 });
await admin.connect();
try {
  if (schema !== "public") await admin.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
} finally {
  await admin.end();
}

const directory = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const files = (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
try {
  for (const name of files) {
    const version = name.slice(0, name.indexOf("_"));
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      const exists = await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS exists");
      if (exists.rows[0].exists) {
        const applied = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [version]);
        if (applied.rowCount) {
          await client.query("COMMIT");
          console.log(`already applied ${version}`);
          continue;
        }
      }
      await client.query(await readFile(join(directory, name), "utf8"));
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
      await client.query("COMMIT");
      console.log(`applied ${version}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
} finally {
  await closeDb();
}
