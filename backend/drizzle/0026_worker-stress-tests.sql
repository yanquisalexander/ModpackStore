CREATE TYPE "public"."worker_stress_status" AS ENUM('pending', 'running', 'completed', 'warning', 'failed', 'aborted_safety', 'cancelled');--> statement-breakpoint
CREATE TABLE "worker_stress_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mode" varchar(16) DEFAULT 'targeted' NOT NULL,
	"target_worker_id" uuid,
	"preset" varchar(32) DEFAULT 'smoke' NOT NULL,
	"status" "worker_stress_status" DEFAULT 'pending' NOT NULL,
	"config" jsonb NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"current_step" varchar(64),
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"results" jsonb,
	"verdict" varchar(16),
	"recommendations" jsonb DEFAULT '[]'::jsonb,
	"error" text,
	"created_by" uuid,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "worker_stress_runs" ADD CONSTRAINT "worker_stress_runs_target_worker_id_workers_id_fk" FOREIGN KEY ("target_worker_id") REFERENCES "public"."workers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_stress_runs" ADD CONSTRAINT "worker_stress_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_worker_stress_status_created" ON "worker_stress_runs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "idx_worker_stress_worker_created" ON "worker_stress_runs" USING btree ("target_worker_id","created_at");
