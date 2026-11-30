import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomBytes, randomUUID } from "node:crypto"

// Runs against a real, migrated Postgres named by GUESTS_TEST_DATABASE_URL
// and is skipped without one. With other test files in the same run, set
// DATABASE_URL to the same value: the first file to load @/lib/db opens the
// pool.
//
// Names guests type must not stay forever (issue 84): once a link has been
// expired or revoked for GUEST_JOINS_KEEP_DAYS, the names typed through it
// are deleted. Links that ended recently, and working links, keep theirs.
const url = process.env.GUESTS_TEST_DATABASE_URL
if (url) process.env.DATABASE_URL = url

const { db } = await import("@/lib/db")
const { sql } = await import("drizzle-orm")
const guests = await import("@/lib/actions/guests")

const DAY = 24 * 3600 * 1000
const userId = randomUUID()
const tag = randomBytes(3).toString("hex")
const links = {
  expiredLongAgo: randomUUID(),
  revokedLongAgo: randomUUID(),
  expiredRecently: randomUUID(),
  active: randomUUID(),
}

async function addLink(id: string, expiresAt: Date, revokedAt: Date | null) {
  await db.execute(sql`
    insert into guest_links (id, secret_hash, room, created_by, expires_at, revoked_at)
    values (${id}, ${randomBytes(32).toString("hex")}, ${`room-${tag}`},
            ${userId}, ${expiresAt}, ${revokedAt})`)
  await db.execute(sql`
    insert into guest_joins (link_id, name, joined_at)
    values (${id}, ${`guest-${tag}`}, ${new Date(expiresAt.getTime() - 3600 * 1000)})`)
}

async function namesOf(id: string) {
  const { rows } = await db.execute(
    sql`select name from guest_joins where link_id = ${id}`
  )
  return rows.length
}

beforeAll(async () => {
  if (!url) return
  await db.execute(sql`
    insert into users (id, name, email, email_verified, username)
    values (${userId}, 'Guests Test', ${`guests-${tag}@example.test`}, true, ${`guests${tag}`})`)
  const now = Date.now()
  await addLink(links.expiredLongAgo, new Date(now - 100 * DAY), null)
  // Still within its expiry window, but revoked long ago.
  await addLink(
    links.revokedLongAgo,
    new Date(now + 1 * DAY),
    new Date(now - 100 * DAY)
  )
  await addLink(links.expiredRecently, new Date(now - 10 * DAY), null)
  await addLink(links.active, new Date(now + 1 * DAY), null)
})

afterAll(async () => {
  if (!url) return
  await db.execute(sql`delete from guest_links where created_by = ${userId}`)
  await db.execute(sql`delete from users where id = ${userId}`)
})

test.skipIf(!url)(
  "names typed through a link that ended long ago are deleted",
  async () => {
    await guests.listGuestLinks.run({ userId, via: "web" }, {})
    expect(await namesOf(links.expiredLongAgo)).toBe(0)
    expect(await namesOf(links.revokedLongAgo)).toBe(0)
    expect(await namesOf(links.expiredRecently)).toBe(1)
    expect(await namesOf(links.active)).toBe(1)
    expect(guests.GUEST_JOINS_KEEP_DAYS).toBe(90)
  }
)
