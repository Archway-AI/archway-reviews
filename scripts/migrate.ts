import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "../src/store/migrate.ts";

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString?.trim()) throw new Error("Missing DATABASE_URL");
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
    console.log(JSON.stringify(await migrate(pool, dir)));
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error("Migration failed. Check DATABASE_URL and database permissions.");
  process.exitCode = 1;
});
