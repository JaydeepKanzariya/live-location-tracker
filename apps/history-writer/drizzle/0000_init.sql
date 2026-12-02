CREATE EXTENSION IF NOT EXISTS timescaledb;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS postgis;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "users" (
  "id" text PRIMARY KEY NOT NULL,
  "issuer" text NOT NULL,
  "display_name" text NOT NULL,
  "email" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "last_login_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "location_history" (
  "recorded_at" timestamptz NOT NULL,
  "user_id" text NOT NULL,
  "event_id" uuid NOT NULL,
  "geom" geography(Point, 4326) NOT NULL,
  "accuracy_m" real,
  "speed_mps" real,
  "heading_deg" real,
  "source" text NOT NULL,
  "kafka_partition" smallint NOT NULL,
  "kafka_offset" bigint NOT NULL,
  CONSTRAINT "location_history_pkey" PRIMARY KEY("user_id", "recorded_at", "event_id")
);
--> statement-breakpoint
SELECT create_hypertable('location_history', by_range('recorded_at', INTERVAL '1 day'), if_not_exists => TRUE);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "location_history_user_recorded_idx" ON "location_history" ("user_id", "recorded_at" DESC);
--> statement-breakpoint
ALTER TABLE "location_history" SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'user_id',
  timescaledb.compress_orderby = 'recorded_at DESC'
);
--> statement-breakpoint
SELECT add_compression_policy('location_history', INTERVAL '2 days', if_not_exists => TRUE);
--> statement-breakpoint
SELECT add_retention_policy('location_history', INTERVAL '30 days', if_not_exists => TRUE);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "user_last_location" (
  "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id"),
  "geom" geography(Point, 4326) NOT NULL,
  "recorded_at" timestamptz NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_last_location_geom_idx" ON "user_last_location" USING GIST ("geom");
