CREATE TABLE `audit_jobs` (
	`id` varchar(36) NOT NULL,
	`owner_hash` varchar(64) NOT NULL,
	`input_url` varchar(2048) NOT NULL,
	`status` enum('queued','crawling','finalizing','completed','failed','cancelled') NOT NULL DEFAULT 'queued',
	`snapshot` longtext,
	`report` longtext,
	`scanned` int NOT NULL DEFAULT 0,
	`discovered` int NOT NULL DEFAULT 0,
	`message` varchar(500),
	`revision` int NOT NULL DEFAULT 0,
	`lease_until` bigint NOT NULL DEFAULT 0,
	`created_at` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `audit_jobs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `audit_rate_limits` (
	`key` varchar(64) NOT NULL,
	`count` int NOT NULL,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `audit_rate_limits_key` PRIMARY KEY(`key`)
);
--> statement-breakpoint
CREATE TABLE `audit_schedules` (
	`id` varchar(36) NOT NULL,
	`owner_hash` varchar(64) NOT NULL,
	`input_url` varchar(2048) NOT NULL,
	`cadence` enum('daily','weekly') NOT NULL,
	`next_run_at` bigint NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `audit_schedules_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `audit_jobs_owner` ON `audit_jobs` (`owner_hash`,`created_at`);--> statement-breakpoint
CREATE INDEX `audit_jobs_work` ON `audit_jobs` (`status`,`lease_until`,`updated_at`);--> statement-breakpoint
CREATE INDEX `audit_jobs_expiry` ON `audit_jobs` (`expires_at`);--> statement-breakpoint
CREATE INDEX `audit_rate_expiry` ON `audit_rate_limits` (`expires_at`);--> statement-breakpoint
CREATE INDEX `audit_schedules_owner` ON `audit_schedules` (`owner_hash`);--> statement-breakpoint
CREATE INDEX `audit_schedules_due` ON `audit_schedules` (`next_run_at`);