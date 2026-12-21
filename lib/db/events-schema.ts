// What the LiveKit server told us, one row per webhook: the dashboard's
// history. LiveKit itself forgets a room the moment it closes.
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core"

export const livekitEvent = pgTable(
  "livekit_events",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    /** room_started, participant_left, egress_ended, … */
    event: text().notNull(),
    /** When LiveKit sent it. */
    at: timestamp({ withTimezone: true, mode: "date" }).notNull(),
    room: text(),
    roomSid: text(),
    /** On participant events: the member (meet user id, device part dropped),
     * or the identity of a guest, the recorder or an agent. */
    participant: text(),
    /** On participant events: LiveKit's sid for this one connection, so two
     * devices of one member stay apart. Null on rows from before it was kept. */
    participantSid: text(),
    /** How long they stayed, on participant_left. */
    participantSeconds: integer(),
    /** On participant events: a member, not the recorder, an agent or the
     * hidden summary participant. Null on rows from before it was kept. */
    member: boolean(),
    egressId: text(),
    /** EgressStatus name, on egress events: EGRESS_COMPLETE, EGRESS_FAILED, … */
    egressStatus: text(),
    /** The recording's length and size, on egress_ended. */
    egressSeconds: integer(),
    egressBytes: bigint({ mode: "number" }),
    /** On egress_ended: when the file's own first frame was taken, which is
     * later than the egress started (the recorder waits for a track). */
    egressFileStartedAt: timestamp({ withTimezone: true, mode: "date" }),
    error: text(),
    /** On room_started: the opener's username and the project group's slug
     * from the room's metadata, which only meet sets. A recording is copied
     * into this opener's cloud and told to this group (lib/actions/cloud.ts),
     * so whose it is comes from LiveKit's signed word, not the uploader's. */
    opener: text(),
    group: text(),
  },
  (table) => [
    index("livekit_events_at_idx").on(table.at),
    index("livekit_events_room_idx").on(table.room, table.event),
  ]
)
