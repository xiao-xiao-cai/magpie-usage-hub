CREATE TABLE `session_titles` (
	`source_id` text NOT NULL,
	`generation` integer NOT NULL,
	`session_key` text NOT NULL,
	`title` text NOT NULL,
	PRIMARY KEY(`source_id`, `generation`, `session_key`),
	FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON UPDATE no action ON DELETE no action
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
PRAGMA user_version = 9;
