import pg from "pg";
import dotenv from "dotenv";
dotenv.config();

// Single shared connection pool. Never instantiate `new pg.Client()` per
// request — the pool handles reuse and backpressure for you.
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost")
    ? false
    : { rejectUnauthorized: false },
});

pool.on("error", (err) => {
  console.error("Unexpected Postgres error on idle client", err);
});
