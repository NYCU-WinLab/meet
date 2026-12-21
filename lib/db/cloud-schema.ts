// The lab cloud (portal.winlab.tw/cloud, portal issue 721): each finished
// recording is copied into its opener's own cloud, as the opener.
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core"

import { user } from "@/lib/db/auth-schema"
import { recording } from "@/lib/db/recordings-schema"

/** A member's link to their lab cloud: only the offline refresh token,
 * sealed (lib/seal.ts). An access token is made from it for each copy and
 * never kept, so revoking the consent stops the next copy. */
export const cloudToken = pgTable("cloud_tokens", {
  userId: uuid()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** The Keycloak account the member consented with. */
  sub: text().notNull(),
  refreshToken: text().notNull(),
  createdAt: timestamp({ withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp({ withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull(),
})

/** Copying one recording into its opener's cloud. state: waiting (not yet
 * settled or not yet tried), uploading (upload_id is the portal upload),
 * done (file_id holds the cloud file, checked by size and sha256), or
 * not_kept (reason no_space, too_large or no_link; the Nextcloud copy
 * stays, and the opener may try again). One copier runs at a time
 * (an advisory lock, lib/actions/cloud.ts). */
export const recordingCopy = pgTable(
  "recording_cloud_copies",
  {
    recordingId: text()
      .primaryKey()
      .references(() => recording.id, { onDelete: "cascade" }),
    state: text().notNull().default("waiting"),
    reason: text(),
    uploadId: text(),
    fileId: text(),
    attempts: integer().notNull().default(0),
    /** The last failure that will be tried again, for the logs. */
    error: text(),
    nextAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp({ withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("recording_cloud_copies_next_idx").on(table.nextAt)]
)
