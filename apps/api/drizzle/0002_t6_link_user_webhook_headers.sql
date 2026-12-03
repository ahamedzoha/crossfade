ALTER TABLE `playlist_links` ADD `user_id` text REFERENCES users(id);--> statement-breakpoint
CREATE INDEX `links_user_idx` ON `playlist_links` (`user_id`);--> statement-breakpoint
ALTER TABLE `webhooks` ADD `headers_enc` text;--> statement-breakpoint
UPDATE `playlist_links` SET `user_id` = (SELECT `user_id` FROM `playlists` WHERE `playlists`.`id` = `playlist_links`.`playlist_id`) WHERE `user_id` IS NULL;
