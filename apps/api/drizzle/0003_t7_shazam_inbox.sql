CREATE TABLE `shazam_items` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`title` text NOT NULL,
	`artist` text NOT NULL,
	`album` text,
	`isrc` text,
	`apple_music_id` text,
	`apple_music_url` text,
	`shazam_key` text,
	`shazam_url` text,
	`first_heard_at` integer NOT NULL,
	`last_heard_at` integer NOT NULL,
	`last_source` text NOT NULL,
	`sources` text NOT NULL,
	`count` integer DEFAULT 1 NOT NULL,
	`state` text NOT NULL,
	`tag` text,
	`track_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `shazam_user_key_idx` ON `shazam_items` (`user_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `shazam_user_state_idx` ON `shazam_items` (`user_id`,`state`);