CREATE TYPE "public"."worker_status" AS ENUM('online', 'idle', 'busy', 'paused', 'draining', 'offline', 'revoked');--> statement-breakpoint
CREATE TYPE "public"."worker_desired_state" AS ENUM('active', 'paused', 'draining', 'revoked');--> statement-breakpoint
CREATE TABLE "workers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(64) NOT NULL,
	"hostname" varchar(128),
	"token_prefix" varchar(16) NOT NULL,
	"token_hash" text NOT NULL,
	"status" "worker_status" DEFAULT 'offline' NOT NULL,
	"desired_state" "worker_desired_state" DEFAULT 'active' NOT NULL,
	"assigned_queues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"active_queues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"profile_override" varchar(16) DEFAULT 'auto' NOT NULL,
	"max_heavy_jobs" integer,
	"download_concurrency" integer,
	"upload_concurrency" integer,
	"config_version" integer DEFAULT 1 NOT NULL,
	"credentials_version" integer DEFAULT 1 NOT NULL,
	"last_credentials_fetched_at" timestamp with time zone,
	"last_heartbeat_at" timestamp with time zone,
	"ip_address" varchar(64),
	"capabilities" jsonb,
	"telemetry" jsonb,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workers_token_prefix_unique" UNIQUE("token_prefix"),
	CONSTRAINT "workers_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "worker_enrollment_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" varchar(64) NOT NULL,
	"prefix" varchar(16) NOT NULL,
	"token_hash" text NOT NULL,
	"preset_queues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"preset_profile" varchar(16) DEFAULT 'auto' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"use_count" integer DEFAULT 0 NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_by_worker_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "worker_enrollment_tokens_prefix_unique" UNIQUE("prefix"),
	CONSTRAINT "worker_enrollment_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "worker_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"worker_id" uuid NOT NULL,
	"type" varchar(48) NOT NULL,
	"message" text NOT NULL,
	"metadata" jsonb,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workers" ADD CONSTRAINT "workers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_enrollment_tokens" ADD CONSTRAINT "worker_enrollment_tokens_last_used_by_worker_id_workers_id_fk" FOREIGN KEY ("last_used_by_worker_id") REFERENCES "public"."workers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_enrollment_tokens" ADD CONSTRAINT "worker_enrollment_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_events" ADD CONSTRAINT "worker_events_worker_id_workers_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."workers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_events" ADD CONSTRAINT "worker_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workers_status" ON "workers" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_workers_last_heartbeat" ON "workers" USING btree ("last_heartbeat_at");--> statement-breakpoint
CREATE INDEX "idx_worker_events_worker_created" ON "worker_events" USING btree ("worker_id","created_at");
