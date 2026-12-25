/**
 * control-client.ts — Cliente del worker hacia el Control Plane central.
 *
 * Responsabilidades:
 * 1. Leer solo { controlUrl, workerToken, workerId } desde WORKER_CONFIG_FILE
 *    (0600) o variables de entorno. Ningún secreto de DB/R2/Redis se guarda en disco.
 * 2. Pedir credenciales en runtime (`POST /v1/worker-agent/credentials`) y
 *    guardarlas únicamente en memoria (`runtime-config.ts`).
 * 3. Enviar heartbeat cada N segundos con telemetría y recibir directivas:
 *    - desiredQueues (asignación de colas en caliente desde la UI)
 *    - desiredState (`active` | `paused` | `draining` | `revoked`)
 *    - profileOverride / límites de concurrencia
 *    - credentialsVersion (para rotar credenciales sin reinstalar)
 */

import { log } from "@/lib/logger.ts";
import { setRuntimeConfig, clearRuntimeSecrets } from "@/worker/runtime-config.ts";
import { detectHostCapabilities, type HostCapabilities, type WorkerProfileName } from "@/lib/auto-tune.ts";
import type { WorkerQueueName } from "@/worker/queues.ts";
import type { StressTestConfig } from "@/worker/stress-runner.ts";

export interface ControlPlaneFileConfig {
    controlUrl: string;
    workerToken: string;
    workerId?: string;
    workerName?: string;
    tmpDir?: string;
    installMode?: string;
}

export interface RuntimeCredentialsPayload {
    credentialsVersion: number;
    expiresInSeconds: number;
    assignedQueues: WorkerQueueName[];
    redisUrl?: string;
    databaseUrl?: string;
    r2?: {
        accountId: string;
        bucket: string;
        publicDomain?: string;
        accessKeyId: string;
        secretAccessKey: string;
    };
    curseforgeApiKey?: string;
}

export interface HeartbeatDirective {
    workerId: string;
    desiredQueues: WorkerQueueName[];
    desiredState: "active" | "paused" | "draining" | "revoked";
    profileOverride: "auto" | WorkerProfileName;
    maxHeavyJobs: number | null;
    downloadConcurrency: number | null;
    uploadConcurrency: number | null;
    configVersion: number;
    credentialsVersion: number;
    heartbeatIntervalSeconds: number;
    pendingStressRun?: { runId: string; preset: string; config: StressTestConfig } | null;
    cancelStressRunId?: string | null;
}

export interface HeartbeatTelemetry {
    status: string;
    activeQueues: string[];
    telemetry: {
        rss: number;
        heapTotal: number;
        heapUsed: number;
        sysTotal: number;
        sysFree: number;
        diskFree: number | null;
        activeJobId: string | null;
        activeQueue: string | null;
        profileName: string;
        heavyActive: number;
        heavyMax: number;
        completedSession: number;
        failedSession: number;
        uptimeMs: number;
    };
}

export const WORKER_VERSION = "1.1.0";

export async function loadControlPlaneConfig(configPathOverride?: string): Promise<ControlPlaneFileConfig | null> {
    const configPath = configPathOverride || Deno.env.get("WORKER_CONFIG_FILE") || "";
    if (configPath) {
        const raw = await Deno.readTextFile(configPath);
        const parsed = JSON.parse(raw) as Partial<ControlPlaneFileConfig>;
        if (!parsed.controlUrl || !parsed.workerToken) {
            throw new Error(`Invalid worker config at ${configPath}: missing controlUrl or workerToken`);
        }
        return {
            controlUrl: parsed.controlUrl.replace(/\/+$/, ""),
            workerToken: parsed.workerToken.trim(),
            workerId: parsed.workerId,
            workerName: parsed.workerName,
            tmpDir: parsed.tmpDir,
            installMode: parsed.installMode,
        };
    }

    const controlUrl = Deno.env.get("WORKER_CONTROL_URL")?.replace(/\/+$/, "");
    const envToken = Deno.env.get("WORKER_TOKEN")?.trim();
    const tokenFile = Deno.env.get("WORKER_TOKEN_FILE");
    let workerToken = envToken || "";
    if (!workerToken && tokenFile) {
        workerToken = (await Deno.readTextFile(tokenFile)).trim();
    }

    if (!controlUrl || !workerToken) return null;
    return {
        controlUrl,
        workerToken,
        workerId: Deno.env.get("WORKER_ID") || undefined,
    };
}

export class WorkerControlClient {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private stopped = false;
    private capabilities: HostCapabilities;
    private lastConfigVersion = 0;
    private lastCredentialsVersion = 0;
    private failureStreak = 0;

    constructor(private readonly config: ControlPlaneFileConfig) {
        this.capabilities = detectHostCapabilities(WORKER_VERSION, config.tmpDir);
        setRuntimeConfig({
            workerId: config.workerId,
            workerName: config.workerName,
        });
    }

    getWorkerId(): string {
        return this.config.workerId || this.capabilities.hostname || "local";
    }

    private headers(): Record<string, string> {
        return {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${this.config.workerToken}`,
        };
    }

    async fetchCredentials(): Promise<RuntimeCredentialsPayload> {
        const res = await fetch(`${this.config.controlUrl}/v1/worker-agent/credentials`, {
            method: "POST",
            headers: this.headers(),
        });

        if (res.status === 401 || res.status === 403 || res.status === 410) {
            throw new RevokedWorkerError(`Worker credentials rejected (HTTP ${res.status})`);
        }
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`Failed to fetch runtime credentials: HTTP ${res.status} ${text.slice(0, 200)}`);
        }

        const json = await res.json() as { success: boolean; data: RuntimeCredentialsPayload };
        const creds = json.data;
        this.lastCredentialsVersion = creds.credentialsVersion;

        setRuntimeConfig({
            databaseUrl: creds.databaseUrl,
            redisUrl: creds.redisUrl,
            r2: creds.r2,
            curseforgeApiKey: creds.curseforgeApiKey,
            credentialsVersion: creds.credentialsVersion,
            fetchedAt: Date.now(),
            expiresInSeconds: creds.expiresInSeconds,
        });

        return creds;
    }

    async sendHeartbeat(telemetry: HeartbeatTelemetry, includeCapabilities = false): Promise<HeartbeatDirective> {
        const res = await fetch(`${this.config.controlUrl}/v1/worker-agent/heartbeat`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({
                ...telemetry,
                ...(includeCapabilities ? {
                    capabilities: {
                        ...this.capabilities,
                        installMode: this.config.installMode,
                    },
                } : {}),
            }),
        });

        if (res.status === 401 || res.status === 403 || res.status === 410) {
            throw new RevokedWorkerError(`Worker token rejected during heartbeat (HTTP ${res.status})`);
        }
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`Heartbeat failed: HTTP ${res.status} ${text.slice(0, 200)}`);
        }

        const json = await res.json() as { success: boolean; data: HeartbeatDirective };
        return json.data;
    }

    async reportEvent(type: string, message: string, metadata?: Record<string, unknown>): Promise<void> {
        try {
            await fetch(`${this.config.controlUrl}/v1/worker-agent/events`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify({ type, message, metadata }),
            });
        } catch {
            // best effort
        }
    }

    async reportStressProgress(
        runId: string,
        payload: Record<string, unknown>,
    ): Promise<{ cancelRequested: boolean }> {
        try {
            const res = await fetch(`${this.config.controlUrl}/v1/worker-agent/stress-tests/${runId}/report`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify(payload),
            });
            if (!res.ok) return { cancelRequested: false };
            const json = await res.json() as { data?: { cancelRequested?: boolean } };
            return { cancelRequested: Boolean(json.data?.cancelRequested) };
        } catch {
            return { cancelRequested: false };
        }
    }

    startHeartbeatLoop(handlers: {
        collectTelemetry: () => HeartbeatTelemetry;
        onDirective: (directive: HeartbeatDirective, needsCredentialsRefresh: boolean) => Promise<void>;
        onStressDirective?: (directive: HeartbeatDirective) => void;
        onRevoked: (reason: string) => Promise<void>;
    }): void {
        let firstBeat = true;
        const scheduleNext = (delayMs: number) => {
            if (this.stopped) return;
            this.timer = setTimeout(() => void tick(), delayMs);
        };

        const tick = async () => {
            if (this.stopped) return;
            try {
                const directive = await this.sendHeartbeat(handlers.collectTelemetry(), firstBeat);
                firstBeat = false;
                this.failureStreak = 0;

                if (directive.desiredState === "revoked") {
                    await handlers.onRevoked("Worker revoked from Admin UI");
                    return;
                }

                const needsCredentialsRefresh = directive.credentialsVersion !== this.lastCredentialsVersion;
                const configChanged = directive.configVersion !== this.lastConfigVersion;

                if (needsCredentialsRefresh || configChanged) {
                    this.lastConfigVersion = directive.configVersion;
                    await handlers.onDirective(directive, needsCredentialsRefresh);
                }

                if (directive.pendingStressRun || directive.cancelStressRunId) {
                    handlers.onStressDirective?.(directive);
                }

                const intervalMs = Math.max(10, directive.heartbeatIntervalSeconds || 30) * 1000;
                scheduleNext(intervalMs);
            } catch (err) {
                if (err instanceof RevokedWorkerError) {
                    log(`[CONTROL] ${err.message}`);
                    await handlers.onRevoked(err.message);
                    return;
                }
                this.failureStreak++;
                const backoffMs = Math.min(120_000, 10_000 * Math.pow(1.5, Math.min(this.failureStreak, 6)));
                log(`[CONTROL_WARN] Heartbeat error (streak=${this.failureStreak}, retry in ${Math.round(backoffMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`);
                scheduleNext(backoffMs);
            }
        };

        // Primer tick casi inmediato para sincronizar estado inicial
        scheduleNext(1_500);
    }

    stop(): void {
        this.stopped = true;
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        clearRuntimeSecrets();
    }
}

export class RevokedWorkerError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RevokedWorkerError";
    }
}
