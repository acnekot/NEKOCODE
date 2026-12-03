CREATE TABLE "relay_account_invites" (
	"id" varchar(64) PRIMARY KEY,
	"code_hash" varchar(128) NOT NULL,
	"note" text,
	"created_by" varchar(255) NOT NULL,
	"created_at" varchar(64) NOT NULL,
	"expires_at" varchar(64),
	"used_by" varchar(255),
	"used_at" varchar(64)
);
--> statement-breakpoint
CREATE TABLE "relay_account_sessions" (
	"id" varchar(64) PRIMARY KEY,
	"user_id" varchar(255) NOT NULL,
	"refresh_token_hash" varchar(128) NOT NULL,
	"label" text,
	"created_at" varchar(64) NOT NULL,
	"last_used_at" varchar(64) NOT NULL,
	"expires_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_accounts" (
	"id" varchar(255) PRIMARY KEY,
	"username" varchar(64) NOT NULL,
	"password_hash" text NOT NULL,
	"role" varchar(16) NOT NULL,
	"disabled_at" varchar(64),
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_settings" (
	"key" varchar(64) PRIMARY KEY,
	"value" jsonb NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_account_invites_code" ON "relay_account_invites" ("code_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_account_sessions_refresh" ON "relay_account_sessions" ("refresh_token_hash");--> statement-breakpoint
CREATE INDEX "idx_relay_account_sessions_user" ON "relay_account_sessions" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_accounts_username" ON "relay_accounts" ("username");