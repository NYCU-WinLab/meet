CREATE TABLE "watched_rooms" (
	"room" text PRIMARY KEY NOT NULL,
	"tracked_since" timestamp with time zone DEFAULT now() NOT NULL,
	"reported_at" timestamp with time zone,
	"heard_at" timestamp with time zone,
	"shared_at" timestamp with time zone,
	"kept_at" timestamp with time zone,
	"empty_since" timestamp with time zone
);
