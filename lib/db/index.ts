import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"

import * as schema from "@/lib/db/schema"

// One pool per server process. DATABASE_URL points at the compose Postgres.
// A database that does not answer fails within seconds rather than when
// the OS gives up on the connection (minutes): a recording start that
// cannot take its lock then goes ahead (lib/actions/recording-facts.ts).
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10_000,
})

export const db = drizzle(pool, { schema, casing: "snake_case" })
export type Db = typeof db
