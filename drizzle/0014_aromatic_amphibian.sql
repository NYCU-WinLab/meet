CREATE TABLE "cloud_tokens" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"sub" text NOT NULL,
	"refresh_token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recording_cloud_copies" (
	"recording_id" text PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"reason" text,
	"upload_id" text,
	"file_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "livekit_events" ADD COLUMN "opener" text;--> statement-breakpoint
ALTER TABLE "livekit_events" ADD COLUMN "group" text;--> statement-breakpoint
ALTER TABLE "cloud_tokens" ADD CONSTRAINT "cloud_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_cloud_copies" ADD CONSTRAINT "recording_cloud_copies_recording_id_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."recordings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recording_cloud_copies_next_idx" ON "recording_cloud_copies" USING btree ("next_at");--> statement-breakpoint
CREATE INDEX "livekit_events_room_idx" ON "livekit_events" USING btree ("room","event");