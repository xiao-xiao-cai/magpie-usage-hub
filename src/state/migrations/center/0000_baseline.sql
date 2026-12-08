CREATE TABLE `center_meta` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`manage_revision` text NOT NULL,
	`time_zone` text NOT NULL,
	CONSTRAINT "center_meta_singleton_check" CHECK("center_meta"."singleton" = 1)
) STRICT;
--> statement-breakpoint
CREATE TABLE `session_summaries` (
	`source_id` text NOT NULL,
	`generation` integer NOT NULL,
	`session_key` text NOT NULL,
	`agent` text NOT NULL,
	`first_hour` integer NOT NULL,
	`last_hour` integer NOT NULL,
	`models` text NOT NULL,
	`totals` text NOT NULL,
	PRIMARY KEY(`source_id`, `generation`, `session_key`),
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE no action
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `session_by_time` ON `session_summaries` (`source_id`,`generation`,"last_hour" DESC);
--> statement-breakpoint
CREATE TABLE `sources` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`enabled` integer NOT NULL,
	`revision` text NOT NULL,
	`phase` text DEFAULT 'backfill' NOT NULL,
	`cursor` text DEFAULT 'start' NOT NULL,
	`has_more` integer DEFAULT 0 NOT NULL,
	`active_generation` integer,
	`write_generation` integer DEFAULT 1 NOT NULL,
	`last_seen_at` text,
	`last_synced_at` text,
	`last_page_at` text,
	`recovery_reason` text,
	`missing_rows` integer,
	`gap_from` text,
	`gap_to` text,
	`report_digest` text,
	`receipt_revision` text,
	`receipt` text,
	`runtime_snapshot` text,
	`activity_snapshot` text
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `sources_report_digest_unique` ON `sources` (`report_digest`);
--> statement-breakpoint
CREATE TABLE `usage_buckets` (
	`source_id` text NOT NULL,
	`generation` integer NOT NULL,
	`bucket_key` text NOT NULL,
	`time_ms` integer NOT NULL,
	`agent` text NOT NULL,
	`model` text NOT NULL,
	`totals` text NOT NULL,
	`session_totals` text NOT NULL,
	PRIMARY KEY(`source_id`, `generation`, `bucket_key`),
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE no action
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `usage_by_time` ON `usage_buckets` (`source_id`,`generation`,`time_ms`);
--> statement-breakpoint
PRAGMA user_version = 8;
