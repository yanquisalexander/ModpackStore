import { db } from "@/db/client.ts";
import {
    workerStressRunsTable,
    workersTable,
    WorkerStressStatus,
    type WorkerStressConfig,
    type WorkerStressResults,
} from "@/db/schema.ts";
import { eq, and, desc, inArray } from "drizzle-orm";
import { StressTestQueue } from "@/worker/queues.ts";
import {
    STRESS_PRESETS,
    sanitizeStressConfig,
    type StressPresetName,
    type StressTestConfig,
} from "@/worker/stress-runner.ts";
import { workerRegistryService } from "@/services/worker-registry.service.ts";

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

export const workerStressService = {
    listPresets() {
        return Object.entries(STRESS_PRESETS).map(([id, meta]) => ({
            id,
            ...meta,
        }));
    },

    async createStressRun(
        params: {
            mode: "targeted" | "fleet";
            targetWorkerId?: string | null;
            preset: StressPresetName;
            config?: Partial<StressTestConfig>;
        },
        actorUserId?: string,
    ) {
        const preset: StressPresetName = params.preset in STRESS_PRESETS ? params.preset : "smoke";
        const mode: "targeted" | "fleet" = params.mode === "fleet" ? "fleet" : "targeted";
        const config = sanitizeStressConfig(preset, params.config);

        if (mode === "targeted") {
            if (!params.targetWorkerId) {
                throw new Error("targetWorkerId is required for targeted stress test");
            }
            const [worker] = await db.select({ id: workersTable.id, name: workersTable.name })
                .from(workersTable)
                .where(eq(workersTable.id, params.targetWorkerId))
                .limit(1);
            if (!worker) {
                throw new Error("Target worker not found");
            }
        }

        const initialResults: WorkerStressResults | null = mode === "fleet"
            ? {
                fleet: {
                    totalJobs: config.jobCount,
                    completedJobs: 0,
                    failedJobs: 0,
                    abortedJobs: 0,
                    latenciesMs: [],
                    workers: {},
                },
            }
            : null;

        const [run] = await db.insert(workerStressRunsTable).values({
            mode,
            targetWorkerId: mode === "targeted" ? params.targetWorkerId! : null,
            preset,
            status: mode === "fleet" ? WorkerStressStatus.RUNNING : WorkerStressStatus.PENDING,
            config: config as WorkerStressConfig,
            progress: 0,
            currentStep: mode === "fleet" ? "enqueuing" : "waiting_worker",
            results: initialResults,
            createdBy: actorUserId ?? null,
            startedAt: mode === "fleet" ? new Date() : null,
        }).returning();

        if (mode === "fleet") {
            const enqueuedAt = Date.now();
            for (let i = 0; i < config.jobCount; i++) {
                await StressTestQueue.add(
                    "worker-stress-test",
                    {
                        runId: run.id,
                        index: i,
                        total: config.jobCount,
                        enqueuedAt,
                        config,
                    },
                    { jobId: `stress-${run.id}-${i}` },
                );
            }
            await db.update(workerStressRunsTable)
                .set({ currentStep: "processing_fleet", updatedAt: new Date() })
                .where(eq(workerStressRunsTable.id, run.id));
        } else if (params.targetWorkerId) {
            await workerRegistryService.recordEvent(
                params.targetWorkerId,
                "stress_test_queued",
                `Stress test "${preset}" queued (${run.id.slice(0, 8)})`,
                { runId: run.id, preset, config },
                actorUserId,
            );
        }

        return run;
    },

    async listRuns(limit = 30) {
        const rows = await db.select()
            .from(workerStressRunsTable)
            .orderBy(desc(workerStressRunsTable.createdAt))
            .limit(Math.max(1, Math.min(limit, 100)));
        return rows;
    },

    async getRun(runId: string) {
        const [row] = await db.select()
            .from(workerStressRunsTable)
            .where(eq(workerStressRunsTable.id, runId))
            .limit(1);
        return row ?? null;
    },

    async cancelRun(runId: string) {
        const existing = await this.getRun(runId);
        if (!existing) return null;

        const isTerminal =
            existing.status === WorkerStressStatus.COMPLETED ||
            existing.status === WorkerStressStatus.WARNING ||
            existing.status === WorkerStressStatus.FAILED ||
            existing.status === WorkerStressStatus.ABORTED_SAFETY ||
            existing.status === WorkerStressStatus.CANCELLED;

        if (isTerminal) return existing;

        const nextStatus = existing.status === WorkerStressStatus.PENDING
            ? WorkerStressStatus.CANCELLED
            : existing.status;

        const [updated] = await db.update(workerStressRunsTable)
            .set({
                cancelRequested: true,
                status: nextStatus,
                completedAt: nextStatus === WorkerStressStatus.CANCELLED ? new Date() : existing.completedAt,
                updatedAt: new Date(),
            })
            .where(eq(workerStressRunsTable.id, runId))
            .returning();

        // Limpiar jobs sintéticos pendientes si es un run de flota
        if (existing.mode === "fleet") {
            const count = existing.config.jobCount ?? 0;
            for (let i = 0; i < count; i++) {
                try {
                    const job = await StressTestQueue.getJob(`stress-${runId}-${i}`);
                    if (job) {
                        const state = await job.getState();
                        if (state === "waiting" || state === "delayed") {
                            await job.remove();
                        }
                    }
                } catch {
                    // best effort
                }
            }
        }

        return updated;
    },

    async deleteRun(runId: string) {
        const existing = await this.getRun(runId);
        if (!existing) return null;
        await db.delete(workerStressRunsTable).where(eq(workerStressRunsTable.id, runId));
        return true;
    },

    /** Consulta liviana llamada desde heartbeat para entregar trabajo dirigido o cancelación. */
    async getWorkerStressDirective(workerId: string): Promise<{
        pendingStressRun: { runId: string; preset: string; config: WorkerStressConfig } | null;
        cancelStressRunId: string | null;
    }> {
        try {
            const [pending] = await db.select()
                .from(workerStressRunsTable)
                .where(
                    and(
                        eq(workerStressRunsTable.mode, "targeted"),
                        eq(workerStressRunsTable.targetWorkerId, workerId),
                        eq(workerStressRunsTable.status, WorkerStressStatus.PENDING),
                        eq(workerStressRunsTable.cancelRequested, false),
                    ),
                )
                .orderBy(desc(workerStressRunsTable.createdAt))
                .limit(1);

            const [cancelling] = await db.select({ id: workerStressRunsTable.id })
                .from(workerStressRunsTable)
                .where(
                    and(
                        eq(workerStressRunsTable.mode, "targeted"),
                        eq(workerStressRunsTable.targetWorkerId, workerId),
                        eq(workerStressRunsTable.status, WorkerStressStatus.RUNNING),
                        eq(workerStressRunsTable.cancelRequested, true),
                    ),
                )
                .limit(1);

            return {
                pendingStressRun: pending
                    ? { runId: pending.id, preset: pending.preset, config: pending.config }
                    : null,
                cancelStressRunId: cancelling?.id ?? null,
            };
        } catch {
            return { pendingStressRun: null, cancelStressRunId: null };
        }
    },

    async reportTargetedRunProgress(
        workerId: string,
        runId: string,
        payload: {
            status?: WorkerStressStatus;
            progress?: number;
            currentStep?: string;
            results?: WorkerStressResults;
            verdict?: string;
            recommendations?: string[];
            error?: string;
        },
    ) {
        const [existing] = await db.select()
            .from(workerStressRunsTable)
            .where(
                and(
                    eq(workerStressRunsTable.id, runId),
                    eq(workerStressRunsTable.targetWorkerId, workerId),
                ),
            )
            .limit(1);
        if (!existing) return null;

        const updates: Record<string, unknown> = {
            updatedAt: new Date(),
        };

        if (payload.status && Object.values(WorkerStressStatus).includes(payload.status)) {
            updates.status = payload.status;
            if (payload.status === WorkerStressStatus.RUNNING && !existing.startedAt) {
                updates.startedAt = new Date();
            }
            if (
                payload.status === WorkerStressStatus.COMPLETED ||
                payload.status === WorkerStressStatus.WARNING ||
                payload.status === WorkerStressStatus.FAILED ||
                payload.status === WorkerStressStatus.ABORTED_SAFETY ||
                payload.status === WorkerStressStatus.CANCELLED
            ) {
                updates.completedAt = new Date();
            }
        }
        if (typeof payload.progress === "number") {
            updates.progress = Math.max(0, Math.min(100, Math.round(payload.progress)));
        }
        if (typeof payload.currentStep === "string") {
            updates.currentStep = payload.currentStep.slice(0, 64);
        }
        if (payload.results) {
            updates.results = payload.results;
        }
        if (payload.verdict === "pass" || payload.verdict === "warning" || payload.verdict === "fail") {
            updates.verdict = payload.verdict;
        }
        if (Array.isArray(payload.recommendations)) {
            updates.recommendations = payload.recommendations.map((s) => String(s).slice(0, 300));
        }
        if (typeof payload.error === "string") {
            updates.error = payload.error.slice(0, 1000);
        }

        const [updated] = await db.update(workerStressRunsTable)
            .set(updates as any)
            .where(eq(workerStressRunsTable.id, runId))
            .returning();

        if (
            updated.completedAt &&
            !existing.completedAt
        ) {
            await workerRegistryService.recordEvent(
                workerId,
                "stress_test_completed",
                `Stress test "${existing.preset}" finished: ${updated.status} (verdict=${updated.verdict ?? "n/a"})`,
                {
                    runId,
                    status: updated.status,
                    verdict: updated.verdict,
                    peakRssBytes: updated.results?.peakRssBytes,
                },
            );
        }

        return updated;
    },

    async recordFleetJobResult(params: {
        runId: string;
        workerTag: string;
        latencyMs: number;
        durationMs: number;
        peakRssBytes: number;
        status: string;
    }) {
        const existing = await this.getRun(params.runId);
        if (!existing) return;

        const fleet = existing.results?.fleet ?? {
            totalJobs: existing.config.jobCount,
            completedJobs: 0,
            failedJobs: 0,
            abortedJobs: 0,
            latenciesMs: [],
            workers: {},
        };

        if (params.status === "completed" || params.status === "warning") {
            fleet.completedJobs++;
        } else if (params.status === "aborted_safety" || params.status === "cancelled") {
            fleet.abortedJobs++;
        } else {
            fleet.failedJobs++;
        }

        fleet.latenciesMs.push(params.latencyMs);
        const sorted = [...fleet.latenciesMs].sort((a, b) => a - b);
        fleet.p50LatencyMs = percentile(sorted, 50);
        fleet.p95LatencyMs = percentile(sorted, 95);

        const workersMap = fleet.workers ?? {};
        const prevW = workersMap[params.workerTag] ?? { completed: 0, failed: 0, peakRssBytes: 0, avgDurationMs: 0 };
        const prevTotal = prevW.completed + prevW.failed;
        const nextTotal = prevTotal + 1;
        workersMap[params.workerTag] = {
            completed: prevW.completed + (params.status === "completed" || params.status === "warning" ? 1 : 0),
            failed: prevW.failed + (params.status === "completed" || params.status === "warning" ? 0 : 1),
            peakRssBytes: Math.max(prevW.peakRssBytes, params.peakRssBytes),
            avgDurationMs: Math.round(((prevW.avgDurationMs * prevTotal) + params.durationMs) / nextTotal),
        };
        fleet.workers = workersMap;

        const finished = fleet.completedJobs + fleet.failedJobs + fleet.abortedJobs;
        const progress = Math.min(100, Math.round((finished / Math.max(1, fleet.totalJobs)) * 100));
        const elapsedMin = Math.max(0.01, (Date.now() - (existing.startedAt ? new Date(existing.startedAt).getTime() : Date.now())) / 60_000);
        fleet.throughputJobsPerMin = Number((fleet.completedJobs / elapsedMin).toFixed(1));

        const done = finished >= fleet.totalJobs;
        const nextStatus = done
            ? (fleet.failedJobs > 0 || fleet.abortedJobs > 0
                ? (fleet.completedJobs > 0 ? WorkerStressStatus.WARNING : WorkerStressStatus.FAILED)
                : WorkerStressStatus.COMPLETED)
            : existing.status;

        const verdict = done
            ? (nextStatus === WorkerStressStatus.COMPLETED ? "pass" : nextStatus === WorkerStressStatus.WARNING ? "warning" : "fail")
            : existing.verdict;

        const recommendations = done
            ? [
                `${fleet.completedJobs}/${fleet.totalJobs} jobs completados · p50=${fleet.p50LatencyMs}ms p95=${fleet.p95LatencyMs}ms · ${fleet.throughputJobsPerMin} jobs/min.`,
            ]
            : existing.recommendations;

        await db.update(workerStressRunsTable)
            .set({
                results: {
                    ...(existing.results ?? {}),
                    fleet,
                    peakRssBytes: Math.max(existing.results?.peakRssBytes ?? 0, params.peakRssBytes),
                },
                progress,
                status: nextStatus,
                verdict,
                recommendations,
                currentStep: done ? "completed" : `processing_fleet (${finished}/${fleet.totalJobs})`,
                completedAt: done ? new Date() : null,
                updatedAt: new Date(),
            } as any)
            .where(
                and(
                    eq(workerStressRunsTable.id, params.runId),
                    inArray(workerStressRunsTable.status, [WorkerStressStatus.PENDING, WorkerStressStatus.RUNNING]),
                ),
            );
    },
};
