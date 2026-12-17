// What lib/recording-watch.ts knows about each open room, kept here rather
// than in one process's memory: during a deploy two web slots run side by
// side, a request may land on either, and a slot that starts fresh must
// still know that someone spoke, shared or pressed "keep recording". A row
// is written column by column (who writes a column is fixed), and is
// deleted once its room has closed.
import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

const at = () => timestamp({ withTimezone: true, mode: "date" })

export const watchedRoom = pgTable("watched_rooms", {
  room: text().primaryKey().notNull(),
  /** When the watcher first knew of the room: quiet time never counts from
   * before it, since nothing was known then. */
  trackedSince: at().notNull().defaultNow(),
  /** The summary service's last report, and the last speech it heard. */
  reportedAt: at(),
  heardAt: at(),
  /** The last time the watcher saw a member sharing a screen. */
  sharedAt: at(),
  /** The last press of "keep recording". */
  keptAt: at(),
  /** Since when the watcher has seen no member in the room; null while one
   * is there. */
  emptySince: at(),
})
