import "dotenv/config";
import pg from "pg";
import { loadMigrations, runMigrationsOnPool } from "./migration-runner.ts";
async function migrate() {
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL
  });
  try {
    // The schema comes from versioned files in ./migrations. The runner takes its own
    // connection (it holds a session advisory lock and transactions) and destroys it
    // instead of returning it to the pool if the lock release cannot be confirmed.
    const result = await runMigrationsOnPool(pool, loadMigrations());
    console.log(
      result.applied.length > 0
        ? `Applied migrations: ${result.applied.join(", ")}`
        : `Schema is up to date (${result.alreadyApplied.length} migrations applied)`
    );
    // Seed data below is not schema and is not versioned.
    await pool.query(`
    INSERT INTO worlds (id, name, scope, owner_id)
    VALUES ('solana-main', 'Solana Market World', 'solana', 'local-user')
    ON CONFLICT (id) DO NOTHING;
    `);
    if (process.env.NODE_ENV !== "production" && process.env.MW_ALLOW_DEV_AUTH === "true") {
      await pool.query(`
      INSERT INTO users (id, subject, display_name)
      VALUES ('dev-user', 'dev-user', 'Development User')
      ON CONFLICT (id) DO NOTHING;
      INSERT INTO world_members (world_id, user_id, role)
      VALUES ('solana-main', 'dev-user', 'owner')
      ON CONFLICT (world_id, user_id) DO NOTHING;
      `);
    }
  } finally {
    await pool.end();
  }
}
migrate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
