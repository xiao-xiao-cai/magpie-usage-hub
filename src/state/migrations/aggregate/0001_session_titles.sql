CREATE TABLE `session_titles` (
	`session_key` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
PRAGMA user_version = 3;
