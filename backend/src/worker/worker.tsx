/** @jsxImportSource @hono/hono/jsx */

import { Worker } from "bullmq";
import { Hono } from "@hono/hono";
import {
    getRedisConnection,
    configureRedis,
    resetRedisConnection,
} from "@/services/redis.ts";
import { getJobHandler } from "@/jobs/index.ts";
import {
    ProcessModpackFilesQueue,
    WORKER_QUEUE_NAMES,
    isValidQueueName,
    resetQueues,
    type WorkerQueueName,
} from "@/worker/queues.ts";
import { db, configureDatabase, closeDatabase, isDatabaseConfigured } from "@/db/client.ts";
import { modpackVersionProcessingJobsTable, ProcessingJobStatus } from "@/db/schema.ts";
import { eq, and, lt, ne, or } from "drizzle-orm";
import { StatusPage } from "./status-page.tsx";
import type { StatusPageData } from "./status-page.tsx";
import { log, getLogBuffer, subscribeLogs } from "@/lib/logger.ts";
import { cleanupOldTempZips, resetR2Client } from "@/lib/r2.ts";
import {
    getWorkerProfile,
    getWorkerTempDir,
    downgradeProfile,
    forceWorkerProfile,
    applyProfileOverride,
    formatProfileLine,
    getDiskFreeBytes,
    cleanupOrphanTempFiles,
} from "@/lib/auto-tune.ts";
import {
    loadControlPlaneConfig,
    WorkerControlClient,
    type HeartbeatDirective,
} from "@/worker/control-client.ts";
import { runStressTest, type StressTestConfig } from "@/worker/stress-runner.ts";
import { clearRuntimeSecrets, getRuntimeConfig } from "@/worker/runtime-config.ts";

/**
 * Mutex global de jobs pesados: cuando `maxHeavyJobsParallel === 1` (survival/small),
 * pausa temporalmente los otros BullMQ Workers del proceso mientras corre un job
 * pesado para evitar lock-hoisting (que un nodo ocupado lockee jobs de otra cola).
 */
class HeavyJobMutex {
    private active = 0;
    private waiters: Array<() => void> = [];
    constructor(private max: number) {}

    setMax(max: number) {
        this.max = Math.max(1, max);
        while (this.active < this.max && this.waiters.length > 0) {
            const next = this.waiters.shift();
            if (next) next();
        }
    }

    getMax(): number {
        return this.max;
    }

    async acquire(): Promise<() => void> {
        while (this.active >= this.max) {
            await new Promise<void>((resolve) => this.waiters.push(resolve));
        }
        this.active++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.active = Math.max(0, this.active - 1);
            const next = this.waiters.shift();
            if (next) next();
        };
    }

    getActive(): number {
        return this.active;
    }
}

function parseEnvQueues(): WorkerQueueName[] {
    const raw = Deno.env.get("WORKER_QUEUES")?.trim();
    if (!raw) return [...WORKER_QUEUE_NAMES];
    const parsed = raw.split(",")
        .map((s) => s.trim())
        .filter((s): s is WorkerQueueName => isValidQueueName(s));
    return parsed.length > 0 ? parsed : [...WORKER_QUEUE_NAMES];
}

function getLockDurationForQueue(queueName: WorkerQueueName): number {
    if (queueName === "backup-operations") return 300_000;
    return Math.max(30_000, getWorkerProfile().lockDurationMs);
}

let server: Deno.HttpServer | null = null;
let startedAt = Date.now();
let workerStatus = "initializing";
let completedCount = 0;
let failedCount = 0;
let activeJobId: string | null = null;
let activeQueueName: WorkerQueueName | null = null;
let controlClient: WorkerControlClient | null = null;
let desiredState: "active" | "paused" | "draining" | "revoked" = "active";
let workerId = "local";
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let isShuttingDown = false;
let redisErrorBound = false;
let activeStressRunId: string | null = null;
let activeStressAbort: AbortController | null = null;

const activeWorkers = new Map<WorkerQueueName, Worker>();
const heavyMutex = new HeavyJobMutex(getWorkerProfile().maxHeavyJobsParallel);

function lowMemCounterKey(): string {
    return `worker:${workerId}:lowmem:count`;
}

async function recordLowMemoryAbort(): Promise<void> {
    try {
        const key = lowMemCounterKey();
        const conn = getRedisConnection();
        await conn.incr(key);
        await conn.expire(key, 24 * 3600);
    } catch {
        // best effort
    }
    if (controlClient) {
        void controlClient.reportEvent("low_memory", "Worker aborted job due to LOW_MEMORY/LOW_DISK guard", {
            profile: getWorkerProfile().name,
        });
    }
}

async function clearLowMemoryCounter(): Promise<void> {
    try {
        await getRedisConnection().del(lowMemCounterKey());
    } catch {
        // best effort
    }
}

/** Backoff automático por worker: si hubo ≥2 abortos LOW_MEMORY, bajar un nivel. */
async function applyLowMemoryBackoff(): Promise<void> {
    try {
        const raw = await getRedisConnection().get(lowMemCounterKey());
        const count = raw ? parseInt(raw, 10) : 0;
        if (count >= 2) {
            const lower = downgradeProfile(getWorkerProfile());
            if (lower.name !== getWorkerProfile().name) {
                forceWorkerProfile(lower);
                heavyMutex.setMax(lower.maxHeavyJobsParallel);
                log(`[AUTOTUNE] Backoff (${workerId}): ${count} LOW_MEMORY aborts → profile=${lower.name}`);
            }
        }
    } catch (err) {
        log(`[AUTOTUNE_WARN] Could not check low-mem backoff: ${err}`);
    }
}

function bindRedisErrorHandler() {
    if (redisErrorBound) return;
    redisErrorBound = true;
    getRedisConnection().on("error", (err) => {
        // NO llamamos Deno.exit(1) ante hipos transitorios: ioredis reintenta solo.
        log(`[REDIS_CONNECTION_ERROR] ${err instanceof Error ? err.message : String(err)}`);
        if (workerStatus !== "shutting_down") {
            workerStatus = "degraded";
        }
    });
    getRedisConnection().on("ready", () => {
        if (workerStatus === "degraded") {
            workerStatus = activeJobId ? "busy" : (desiredState === "paused" ? "paused" : "idle");
            log("[REDIS] Connection restored.");
        }
    });
}

function createBullWorker(queueName: WorkerQueueName): Worker {
    const w = new Worker(
        queueName,
        async (job) => {
            const handler = getJobHandler(job.name);
            if (!handler) {
                log(`[${queueName}] No handler registered for job type: ${job.name}`);
                return;
            }

            const release = await heavyMutex.acquire();
            // Evitar lock-hoisting: si este nodo solo permite 1 job pesado,
            // pausar las otras colas locales mientras procesa el job actual.
            const pausedSiblings: Worker[] = [];
            if (heavyMutex.getMax() <= 1 && desiredState === "active") {
                for (const [otherName, otherWorker] of activeWorkers) {
                    if (otherName !== queueName && !otherWorker.isPaused()) {
                        try {
                            await otherWorker.pause();
                            pausedSiblings.push(otherWorker);
                        } catch {
                            // best effort
                        }
                    }
                }
            }

            try {
                if (queueName === "curseforge-import") {
                    const mods = (job.data as { manifest?: { files?: unknown[] } }).manifest?.files?.length ?? "?";
                    log(`Processing CurseForge import job ${job.id} (${mods} mods)`);
                } else {
                    log(`[${queueName}] Processing job ${job.id} (${job.name})`);
                }
                activeJobId = job.id ?? null;
                activeQueueName = queueName;
                workerStatus = "busy";
                await handler(job);
            } finally {
                activeJobId = null;
                activeQueueName = null;
                workerStatus = desiredState === "paused" ? "paused" : (desiredState === "draining" ? "draining" : "idle");
                if (desiredState === "active") {
                    for (const sib of pausedSiblings) {
                        try {
                            sib.resume();
                        } catch {
                            // best effort
                        }
                    }
                }
                release();
            }
        },
        {
            connection: getRedisConnection() as any,
            concurrency: 1,
            maxStalledCount: 1,
            lockDuration: getLockDurationForQueue(queueName),
        },
    );

    w.on("ready", () => {
        log(`[QUEUE:${queueName}] Ready and listening.`);
        if (workerStatus === "initializing") {
            workerStatus = desiredState === "paused" ? "paused" : "idle";
        }
    });
    w.on("active", (job) => {
        log(`[QUEUE:${queueName}] Job ${job.id} active.`);
    });
    w.on("completed", (job) => {
        log(`[QUEUE:${queueName}] Job ${job.id} completed.`);
        completedCount++;
        if (queueName !== "backup-operations") {
            void clearLowMemoryCounter();
        }
    });
    w.on("failed", (job, err) => {
        log(`[QUEUE:${queueName}] Job ${job?.id ?? "unknown"} failed: ${err.message}`);
        failedCount++;
        if (err.message.includes("LOW_MEMORY") || err.message.includes("LOW_DISK")) {
            void recordLowMemoryAbort();
        }
    });
    w.on("error", (err) => {
        log(`[QUEUE:${queueName}:ERROR] ${err instanceof Error ? err.message : String(err)}`);
    });

    if (desiredState === "paused" || desiredState === "draining") {
        void w.pause().catch(() => {});
    }

    return w;
}

async function syncQueues(targetQueues: WorkerQueueName[]): Promise<void> {
    const desired = new Set<WorkerQueueName>(targetQueues);

    // 1. Cerrar colas que ya no están asignadas (espera a que termine job en curso)
    for (const [name, instance] of [...activeWorkers.entries()]) {
        if (!desired.has(name)) {
            log(`[QUEUE:${name}] Unassigning queue (draining active job if any)...`);
            activeWorkers.delete(name);
            await instance.close().catch((err) => {
                log(`[QUEUE:${name}:WARN] Close error: ${err}`);
            });
        }
    }

    // 2. Solo abrir colas si Redis está configurado (en enrollment sin colas, no conecta)
    if (desired.size > 0 && !getRuntimeConfig().redisUrl && !Deno.env.get("REDIS_URL")) {
        log("[QUEUES] Skipping worker start: no Redis credentials available yet.");
        return;
    }

    for (const name of desired) {
        if (!activeWorkers.has(name)) {
            log(`[QUEUE:${name}] Assigning queue...`);
            activeWorkers.set(name, createBullWorker(name));
        }
    }

    if (activeWorkers.size === 0 && workerStatus !== "shutting_down") {
        workerStatus = desiredState === "paused" ? "paused" : "idle";
    }
}

async function applyDesiredState(nextState: "active" | "paused" | "draining" | "revoked") {
    desiredState = nextState;
    if (nextState === "paused" || nextState === "draining") {
        workerStatus = nextState;
        await Promise.allSettled([...activeWorkers.values()].map((w) => w.pause()));
    } else if (nextState === "active") {
        workerStatus = activeJobId ? "busy" : "idle";
        for (const w of activeWorkers.values()) {
            try {
                w.resume();
            } catch {
                // ignore
            }
        }
    }
}

async function closeAllBullWorkers(): Promise<void> {
    const instances = [...activeWorkers.values()];
    activeWorkers.clear();
    await Promise.allSettled(instances.map((w) => w.close()));
}

// --- Status HTTP server ---
const app = new Hono();

app.get("/health", (c) => c.text("OK", 200));
app.get("/", (c) => c.body(null, 204));

app.get("/status", async (c) => {
    const [jobCounts, memory, systemMemory] = await Promise.all([
        (activeWorkers.has("process-modpack-files") || Deno.env.get("REDIS_URL"))
            ? ProcessModpackFilesQueue.getJobCounts().catch(() => null)
            : Promise.resolve(null),
        Promise.resolve(Deno.memoryUsage()),
        Promise.resolve(Deno.systemMemoryInfo()).catch(() => null),
    ]);

    const profile = getWorkerProfile();
    const diskFree = getDiskFreeBytes(getWorkerTempDir());

    const data: StatusPageData = {
        status: workerStatus,
        startedAt,
        completed: completedCount,
        failed: failedCount,
        activeJobId,
        queueName: [...activeWorkers.keys()].join(", ") || "(none)",
        jobCounts: (jobCounts ?? { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 }) as StatusPageData["jobCounts"],
        memory: {
            rss: memory.rss,
            heapTotal: memory.heapTotal,
            heapUsed: memory.heapUsed,
        },
        systemMemory: systemMemory
            ? { total: systemMemory.total, free: systemMemory.free }
            : { total: 0, free: 0 },
        cpuCores: navigator.hardwareConcurrency ?? 0,
        profile: {
            name: profile.name,
            downloadConcurrency: profile.downloadConcurrency,
            uploadConcurrency: profile.uploadConcurrency,
            heavyJobs: profile.maxHeavyJobsParallel,
            heavyActive: heavyMutex.getActive(),
        },
        diskFree,
    };

    return c.html(<StatusPage stats={data} />);
});

app.get("/status/stream", (c) => {
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    let closed = false;

    const cleanup = () => {
        if (closed) return;
        closed = true;
        unsub();
        writer.close().catch(() => {});
    };

    const safeWrite = (line: string) => {
        if (closed) return;
        writer.write(encoder.encode(`data: ${line}\n\n`)).catch(() => cleanup());
    };

    const unsub = subscribeLogs(safeWrite);

    for (const line of getLogBuffer()) {
        safeWrite(line);
    }

    c.req.raw.signal.addEventListener("abort", cleanup);

    return new Response(readable, {
        headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
        },
    });
});

function startServer() {
    if (server) return;
    const desiredPort = (() => {
        try {
            return Number(Deno.env.get("WORKER_PORT") ?? 0);
        } catch {
            return 0;
        }
    })();

    // Si WORKER_PORT no está definido en modo standalone/enrollment, no abrir puerto público innecesario
    if (desiredPort <= 0 && controlClient) {
        return;
    }

    server = Deno.serve(
        {
            port: desiredPort > 0 ? desiredPort : 0,
            onListen: (addr: Deno.NetAddr) => {
                log(`Worker status server listening on port ${addr.port}`);
            },
        },
        app.fetch,
    );
}

// --- Recovery protegido con lock distribuido + filtro correcto por tipo ---
async function recoverStuckJobs() {
    if (!isDatabaseConfigured()) return;
    if (!activeWorkers.has("process-modpack-files")) return;

    const lockKey = "worker:recovery:lock";
    try {
        const acquired = await getRedisConnection().set(lockKey, workerId, "PX", 60_000, "NX");
        if (!acquired) {
            log("[RECOVERY] Another worker holds recovery lock, skipping.");
            return;
        }

        log("Checking for orphaned process-modpack-files jobs...");
        const limit = 50;
        let offset = 0;
        const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);

        while (true) {
            // IMPORTANTE: excluir 'curseforge-import' porque requiere manifest/zipR2Key
            // y pertenece a otra cola.
            const stuckJobs = await db.select()
                .from(modpackVersionProcessingJobsTable)
                .where(
                    and(
                        ne(modpackVersionProcessingJobsTable.fileType, "curseforge-import"),
                        or(
                            eq(modpackVersionProcessingJobsTable.status, ProcessingJobStatus.PENDING),
                            and(
                                eq(modpackVersionProcessingJobsTable.status, ProcessingJobStatus.PROCESSING),
                                lt(modpackVersionProcessingJobsTable.updatedAt, fiveMinAgo),
                            ),
                        ),
                    ),
                )
                .limit(limit)
                .offset(offset);

            if (stuckJobs.length === 0) break;

            log(`Processing batch of ${stuckJobs.length} stuck/stale jobs (offset ${offset})...`);

            for (const record of stuckJobs) {
                if (record.status === ProcessingJobStatus.PROCESSING) {
                    await db.update(modpackVersionProcessingJobsTable)
                        .set({ status: ProcessingJobStatus.PENDING, updatedAt: new Date() })
                        .where(eq(modpackVersionProcessingJobsTable.jobId, record.jobId));
                }

                await ProcessModpackFilesQueue.add(
                    "process-modpack-files",
                    { versionId: record.versionId, fileType: record.fileType },
                    {
                        jobId: record.jobId,
                        delay: 0,
                        removeOnComplete: { age: 3600, count: 100 },
                        removeOnFail: { age: 24 * 3600, count: 100 },
                    },
                );
                log(`  Re-enqueued job ${record.jobId} (${record.fileType})`);
            }

            offset += limit;
        }

        log("Recovery process finished.");
    } catch (err) {
        log(`[RECOVERY_ERROR] Failed to recover stuck jobs: ${err}`);
    }
}

async function runMaintenanceCleanup() {
    try {
        const cleanedLocal = await cleanupOrphanTempFiles();
        if (cleanedLocal > 0) log(`Cleaned up ${cleanedLocal} orphan temp file(s) from disk.`);
        if (getRuntimeConfig().r2 || Deno.env.get("R2_ACCOUNT_ID")) {
            const cleanedR2 = await cleanupOldTempZips(24 * 60 * 60 * 1000);
            if (cleanedR2 > 0) log(`Cleaned up ${cleanedR2} old temp ZIP(s) from R2.`);
        }
    } catch (err) {
        log(`[CLEANUP_WARN] Maintenance cleanup error: ${err}`);
    }
}

async function applyRuntimeCredentialsAndConnections(
    creds: {
        redisUrl?: string;
        databaseUrl?: string;
        r2?: unknown;
    },
    targetQueues: WorkerQueueName[],
): Promise<void> {
    if (creds.databaseUrl) {
        await configureDatabase(creds.databaseUrl);
    }
    resetR2Client();

    let redisChanged = false;
    if (creds.redisUrl) {
        redisChanged = await configureRedis(creds.redisUrl);
        if (redisChanged) {
            redisErrorBound = false;
            await resetQueues();
            await closeAllBullWorkers();
        }
        bindRedisErrorHandler();
    }

    await syncQueues(targetQueues);
}

async function handleDirective(directive: HeartbeatDirective, needsCredentialsRefresh: boolean): Promise<void> {
    log(`[CONTROL] Directive received: queues=[${directive.desiredQueues.join(", ")}] state=${directive.desiredState} profile=${directive.profileOverride} refreshCreds=${needsCredentialsRefresh}`);

    const updatedProfile = applyProfileOverride({
        profileOverride: directive.profileOverride,
        maxHeavyJobs: directive.maxHeavyJobs,
        downloadConcurrency: directive.downloadConcurrency,
        uploadConcurrency: directive.uploadConcurrency,
    });
    heavyMutex.setMax(updatedProfile.maxHeavyJobsParallel);
    log(`[AUTOTUNE] ${formatProfileLine(updatedProfile)}`);

    if (needsCredentialsRefresh && controlClient) {
        const creds = await controlClient.fetchCredentials();
        await applyRuntimeCredentialsAndConnections(creds, directive.desiredQueues);
    } else {
        await syncQueues(directive.desiredQueues);
    }

    await applyDesiredState(directive.desiredState);
}

async function executeTargetedStressRun(runId: string, preset: string, config: StressTestConfig): Promise<void> {
    if (activeStressRunId) return;
    activeStressRunId = runId;
    activeStressAbort = new AbortController();
    const signal = activeStressAbort.signal;

    const release = await heavyMutex.acquire();
    const pausedSiblings: Worker[] = [];
    if (desiredState === "active") {
        for (const [, w] of activeWorkers) {
            if (!w.isPaused()) {
                try {
                    await w.pause();
                    pausedSiblings.push(w);
                } catch {
                    // best effort
                }
            }
        }
    }

    const prevStatus = workerStatus;
    workerStatus = "busy";
    activeJobId = `stress:${runId.slice(0, 8)}`;
    activeQueueName = "worker-stress-test";
    log(`[STRESS:${runId}] Starting targeted benchmark (preset=${preset})...`);

    try {
        await controlClient?.reportStressProgress(runId, {
            status: "running",
            progress: 1,
            currentStep: "starting",
        });

        let lastReportAt = 0;
        const output = await runStressTest({
            runId,
            config,
            signal,
            onProgress: async (progress, step, partial) => {
                if (Date.now() - lastReportAt < 1200 && progress < 100) return;
                lastReportAt = Date.now();
                const res = await controlClient?.reportStressProgress(runId, {
                    status: "running",
                    progress,
                    currentStep: step,
                    results: partial,
                });
                if (res?.cancelRequested) {
                    activeStressAbort?.abort();
                }
            },
        });

        await controlClient?.reportStressProgress(runId, {
            status: output.status,
            progress: 100,
            currentStep: "done",
            results: output.metrics,
            verdict: output.verdict,
            recommendations: output.recommendations,
            ...(output.error ? { error: output.error } : {}),
        });
        log(`[STRESS:${runId}] Finished: status=${output.status} verdict=${output.verdict} duration=${output.metrics.durationMs}ms${output.error ? ` error=${output.error}` : ""}`);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[STRESS:${runId}:ERROR] ${msg}`);
        await controlClient?.reportStressProgress(runId, {
            status: "failed",
            currentStep: "error",
            verdict: "fail",
            error: msg,
        });
    } finally {
        activeJobId = null;
        activeQueueName = null;
        workerStatus = desiredState === "paused" ? "paused" : (desiredState === "draining" ? "draining" : prevStatus === "busy" ? "idle" : prevStatus);
        if (desiredState === "active") {
            for (const sib of pausedSiblings) {
                try { sib.resume(); } catch { /* ignore */ }
            }
        }
        activeStressRunId = null;
        activeStressAbort = null;
        release();
    }
}

export async function gracefulShutdown(signal: string): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;

    log(`\n[SHUTDOWN] Received ${signal}. Gracefully shutting down worker...`);
    workerStatus = "shutting_down";

    try {
        if (cleanupTimer !== null) {
            clearInterval(cleanupTimer);
            cleanupTimer = null;
        }
        if (controlClient) {
            controlClient.stop();
        }
        if (server) {
            log("[SHUTDOWN] Stopping HTTP Server...");
            await server.shutdown();
        }
        log("[SHUTDOWN] Closing BullMQ Workers (waiting for active jobs to finish)...");
        await closeAllBullWorkers();
        await resetQueues();
        log("[SHUTDOWN] Closing Redis & DB connections...");
        await resetRedisConnection();
        await closeDatabase();
        clearRuntimeSecrets();

        log("[SHUTDOWN] Cleanup complete. Exiting process.");
        Deno.exit(0);
    } catch (error) {
        log(`[SHUTDOWN_ERROR] Error during shutdown: ${error}`);
        Deno.exit(1);
    }
}

export async function startWorkerRuntime(options?: { configPath?: string }): Promise<void> {
    log("Initializing worker...");
    startedAt = Date.now();
    const initialProfile = getWorkerProfile();
    log(`[AUTOTUNE] ${formatProfileLine(initialProfile)}`);

    const cpConfig = await loadControlPlaneConfig(options?.configPath);

    if (cpConfig) {
        log(`[CONTROL] Enrollment mode active → ${cpConfig.controlUrl}`);
        controlClient = new WorkerControlClient(cpConfig);
        workerId = controlClient.getWorkerId();

        const creds = await controlClient.fetchCredentials();
        log(`[CONTROL] Runtime credentials loaded in memory (queues: ${creds.assignedQueues.length ? creds.assignedQueues.join(", ") : "none"})`);
        await applyRuntimeCredentialsAndConnections(creds, creds.assignedQueues);

        controlClient.startHeartbeatLoop({
            collectTelemetry: () => {
                const mem = Deno.memoryUsage();
                let sysTotal = 0, sysFree = 0;
                try {
                    const sys = Deno.systemMemoryInfo();
                    sysTotal = sys.total;
                    sysFree = sys.free;
                } catch {
                    // ignore
                }
                const profile = getWorkerProfile();
                return {
                    status: workerStatus,
                    activeQueues: [...activeWorkers.keys()],
                    telemetry: {
                        rss: mem.rss,
                        heapTotal: mem.heapTotal,
                        heapUsed: mem.heapUsed,
                        sysTotal,
                        sysFree,
                        diskFree: getDiskFreeBytes(getWorkerTempDir()),
                        activeJobId,
                        activeQueue: activeQueueName,
                        profileName: profile.name,
                        heavyActive: heavyMutex.getActive(),
                        heavyMax: heavyMutex.getMax(),
                        completedSession: completedCount,
                        failedSession: failedCount,
                        uptimeMs: Date.now() - startedAt,
                    },
                };
            },
            onDirective: handleDirective,
            onStressDirective: (directive) => {
                if (directive.cancelStressRunId && directive.cancelStressRunId === activeStressRunId) {
                    log(`[STRESS:${activeStressRunId}] Cancellation requested from Admin UI.`);
                    activeStressAbort?.abort();
                }
                if (directive.pendingStressRun && !activeStressRunId) {
                    void executeTargetedStressRun(
                        directive.pendingStressRun.runId,
                        directive.pendingStressRun.preset,
                        directive.pendingStressRun.config,
                    );
                }
            },
            onRevoked: async (reason) => {
                log(`[CONTROL] ${reason}. Draining and exiting...`);
                await gracefulShutdown("REVOKED");
            },
        });
    } else {
        // Modo legacy (Render / env vars directas)
        workerId = Deno.env.get("WORKER_ID") || (() => {
            try { return Deno.hostname(); } catch { return "local"; }
        })();
        const envQueues = parseEnvQueues();
        log(`[LEGACY] Env mode active. Queues: ${envQueues.join(", ")}`);
        bindRedisErrorHandler();
        await syncQueues(envQueues);
    }

    startServer();
    if (getRuntimeConfig().redisUrl || Deno.env.get("REDIS_URL")) {
        await applyLowMemoryBackoff();
        await recoverStuckJobs();
    }
    await runMaintenanceCleanup();

    cleanupTimer = setInterval(() => void runMaintenanceCleanup(), 6 * 60 * 60 * 1000);

    Deno.addSignalListener("SIGINT", () => void gracefulShutdown("SIGINT"));
    Deno.addSignalListener("SIGTERM", () => void gracefulShutdown("SIGTERM"));
}
