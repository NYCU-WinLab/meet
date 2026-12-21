// The recording watcher's memory and its two locks, in Postgres, so it
// holds across processes: during a deploy two web slots run together for up
// to a minute, and either may get the summary's reports, a "keep recording"
// press or a LiveKit webhook. Not an action: lib/recording-watch.ts calls it.
//
// Each fact is written on its own, by an upsert of its column only (the
// later time wins), so a report or a press on one slot is never overwritten
// by a watcher reading and writing back the row on the other.
import { notInArray, sql } from "drizzle-orm"

import { db } from "@/lib/db"
import { watchedRoom } from "@/lib/db/schema"
import { emitErrorLog } from "@/lib/otel"

/** What is known about a room, in ms; null when nobody knows. */
export type RoomFacts = {
  trackedSince: number
  reportedAt: number | null
  heardAt: number | null
  sharedAt: number | null
  keptAt: number | null
  emptySince: number | null
}

export type FactsStore = {
  /** The summary service reported, and last heard speech at heardAt. */
  heard(room: string, heardAt: number, now: number): Promise<void>
  /** Someone pressed "keep recording". */
  kept(room: string, now: number): Promise<void>
  /** What the watcher sees in the room now; returns every fact, the ones
   * other slots wrote included. */
  observe(
    room: string,
    seen: { members: number; sharing: boolean },
    now: number
  ): Promise<RoomFacts>
  /** Forgets every room but these, the open ones. */
  keepOnly(open: string[]): Promise<void>
  /** Runs one look at the rooms unless another process is running one;
   * false when it did not run. */
  alone(look: () => Promise<void>): Promise<boolean>
  /** Starts a room's recording unless another process is starting it. */
  startAlone(room: string, start: () => Promise<boolean>): Promise<boolean>
}

// Advisory lock keys, two int4 each: a fixed first half per lock kind.
// Exported for the tests, which hold them as another process would.
export const LOOK = 0x6d656574 // one look at the rooms at a time
export const START = 0x6d657374 // one start per room at a time

const date = (ms: number) => new Date(ms)
const ms = (value: Date | null) => (value ? value.getTime() : null)
const later = (column: string) =>
  sql.raw(`greatest(watched_rooms.${column}, excluded.${column})`)

export const factsStore: FactsStore = {
  async heard(room, heardAt, now) {
    await db
      .insert(watchedRoom)
      .values({
        room,
        trackedSince: date(now),
        reportedAt: date(now),
        heardAt: date(Math.min(heardAt, now)),
      })
      .onConflictDoUpdate({
        target: watchedRoom.room,
        set: {
          reportedAt: sql.raw("excluded.reported_at"),
          heardAt: later("heard_at"),
        },
      })
  },

  async kept(room, now) {
    await db
      .insert(watchedRoom)
      .values({ room, trackedSince: date(now), keptAt: date(now) })
      .onConflictDoUpdate({
        target: watchedRoom.room,
        set: { keptAt: later("kept_at") },
      })
  },

  async observe(room, { members, sharing }, now) {
    const [row] = await db
      .insert(watchedRoom)
      .values({
        room,
        trackedSince: date(now),
        sharedAt: sharing ? date(now) : null,
        emptySince: members > 0 ? null : date(now),
      })
      .onConflictDoUpdate({
        target: watchedRoom.room,
        set: {
          sharedAt: later("shared_at"),
          emptySince:
            members > 0
              ? null
              : sql.raw(
                  "coalesce(watched_rooms.empty_since, excluded.empty_since)"
                ),
        },
      })
      .returning()
    return {
      trackedSince: row.trackedSince.getTime(),
      reportedAt: ms(row.reportedAt),
      heardAt: ms(row.heardAt),
      sharedAt: ms(row.sharedAt),
      keptAt: ms(row.keptAt),
      emptySince: ms(row.emptySince),
    }
  },

  async keepOnly(open) {
    await db.delete(watchedRoom).where(notInArray(watchedRoom.room, open))
  },

  async alone(look) {
    const held = await whileLocked(LOOK, null, look)
    return held.locked
  },

  // Held until LiveKit has the new recording, which then lists it, so the
  // next start in any process sees it and returns false. Without the
  // database the start goes ahead: a meeting is recorded rather than not.
  async startAlone(room, start) {
    let held
    try {
      held = await whileLocked(START, room, start)
    } catch (error) {
      if (!(error instanceof LockUnavailable)) throw error
      emitErrorLog(error.cause, { room, step: "lock recording start" })
      return start()
    }
    return held.locked ? held.value : false
  },
}

/** The lock could not be asked for: no connection, or the query failed. */
class LockUnavailable extends Error {}

/** Runs work while holding a transaction-level advisory lock, or not at all
 * when another session holds it. The lock goes with the transaction, so a
 * process that dies or loses its connection lets go at once. The client is
 * our own for the whole time, as the work may take a minute of LiveKit
 * calls: it listens for errors (a pooled client that is checked out has
 * no listener, and a dropped connection would be an uncaught error), and a
 * client that failed is thrown away rather than given back to the pool. */
export async function whileLocked<T>(
  first: number,
  room: string | null,
  work: () => Promise<T>
): Promise<{ locked: false } | { locked: true; value: T }> {
  let client
  let failed: Error | undefined
  const onError = (error: Error) => {
    failed ??= error
  }
  try {
    client = await db.$client.connect()
    client.on("error", onError)
    await client.query("begin")
    const { rows } = await client.query<{ got: boolean }>(
      room === null
        ? "select pg_try_advisory_xact_lock($1, 0) as got"
        : "select pg_try_advisory_xact_lock($1, hashtext($2)) as got",
      room === null ? [first] : [first, room]
    )
    if (!rows[0]?.got) {
      await client.query("rollback").catch((error: Error) => onError(error))
      client.off("error", onError)
      client.release(failed)
      return { locked: false }
    }
  } catch (error) {
    onError(error as Error)
    if (client) {
      client.off("error", onError)
      client.release(failed)
    }
    throw new LockUnavailable("advisory lock unavailable", { cause: error })
  }
  try {
    return { locked: true, value: await work() }
  } finally {
    // Nothing was written: ending the transaction only lets go of the lock,
    // and a connection that cannot end it is closed, which does too.
    await client.query("commit").catch((error: Error) => onError(error))
    client.off("error", onError)
    client.release(failed)
  }
}
