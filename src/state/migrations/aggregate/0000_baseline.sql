CREATE TABLE `contributions` (
	`row_key` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`bucket_key` text,
	`session_key` text,
	`data` text
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `by_bucket` ON `contributions` (`bucket_key`);
--> statement-breakpoint
CREATE INDEX `by_session` ON `contributions` (`session_key`);
--> statement-breakpoint
CREATE TABLE `progress` (
	`id` integer PRIMARY KEY NOT NULL,
	`centerId` text NOT NULL,
	`generation` integer NOT NULL,
	`cursor` text NOT NULL,
	`timeZone` text NOT NULL,
	`pending` text
) STRICT;
--> statement-breakpoint
CREATE TABLE `secret` (
	`id` integer PRIMARY KEY NOT NULL,
	`value` text NOT NULL
) STRICT;
--> statement-breakpoint
PRAGMA user_version = 2;
