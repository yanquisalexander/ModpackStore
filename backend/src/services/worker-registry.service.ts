import { db } from "@/db/client.ts";
import {
    workersTable,
    workerEnrollmentTokensTable,
    workerEventsTable,
    WorkerStatus,
    WorkerDesiredState,
    type WorkerCapabilities,
    type WorkerTelemetry,
} from "@/db/schema.ts";
import { eq, and, desc, isNull, gt, lt, sql } from "drizzle-orm";
import { workerTokenKV } from "@/worker/kv-worker.ts";
import {
    WORKER_QUEUE_NAMES,
    isValidQueueName,
    getQueueByName,
    type WorkerQueueName,
} from "@/worker/queues.ts";

export const ENROLL_TOKEN_SCHEME = "mpe_";
export const WORKER_TOKEN_SCHEME = "mpw_";
export const HEARTBEAT_OFFLINE_THRESHOLD_MS = 90_000;
export const DEFAULT_CREDENTIALS_TTL_SECONDS = 3600;

export const ALLOWED_PROFILE_OVERRIDES = ["auto", "survival", "small", "standard"] as const;
export type ProfileOverride = typeof ALLOWED_PROFILE_OVERRIDES[number];

export interface ScopedWorkerCredentials {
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

export interface QueueCountsSummary {
    queue: WorkerQueueName;
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
    paused: number;
}

function randomUrlSafe(bytes: number): string {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    let binary = "";
    for (const b of buf) binary += String.fromCharCode(b);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function sha256Hex(input: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

export async function generatePrefixedToken(
    scheme: typeof ENROLL_TOKEN_SCHEME | typeof WORKER_TOKEN_SCHEME,
): Promise<{ full: string; prefix: string; hash: string }> {
    const prefixBytes = new Uint8Array(4);
    crypto.getRandomValues(prefixBytes);
    const prefix = [...prefixBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    const secret = randomUrlSafe(32);
    const full = `${scheme}${prefix}_${secret}`;
    const hash = await sha256Hex(full);
    return { full, prefix, hash };
}

export function parsePrefixedToken(
    bearer: string,
    scheme: typeof ENROLL_TOKEN_SCHEME | typeof WORKER_TOKEN_SCHEME,
): string | null {
    if (!bearer.startsWith(scheme)) return null;
    const rest = bearer.slice(scheme.length);
    const sep = rest.indexOf("_");
    if (sep <= 0) return null;
    const prefix = rest.slice(0, sep);
    if (!/^[0-9a-f]{8}$/.test(prefix) || rest.length - sep - 1 < 16) return null;
    return prefix;
}

export function normalizeQueues(raw: unknown): WorkerQueueName[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<WorkerQueueName>();
    for (const item of raw) {
        if (typeof item === "string" && isValidQueueName(item)) {
            seen.add(item);
        }
    }
    return [...seen];
}

/**
 * Pure helper: arma únicamente las credenciales requeridas por las colas
 * asignadas al worker (principio de mínimo privilegio por cola).
 */
export function buildScopedCredentialsFromEnv(
    assignedQueues: WorkerQueueName[],
    credentialsVersion: number,
    env: (key: string) => string | undefined = (k) => Deno.env.get(k),
): ScopedWorkerCredentials {
    const queues = normalizeQueues(assignedQueues);
    const creds: ScopedWorkerCredentials = {
        credentialsVersion,
        expiresInSeconds: DEFAULT_CREDENTIALS_TTL_SECONDS,
        assignedQueues: queues,
    };

    if (queues.length === 0) return creds;

    // Prefiere usuario Redis ACL dedicado si está configurado
    const redisUrl = env("WORKER_REDIS_URL") || env("REDIS_URL");
    if (redisUrl) creds.redisUrl = redisUrl;

    const needsDb = queues.some((q) =>
        q === "process-modpack-files" ||
        q === "curseforge-import" ||
        q === "backup-operations" ||
        q === "worker-stress-test"
    );
    if (needsDb) {
        const databaseUrl = env("WORKER_DATABASE_URL") || env("DATABASE_URL");
        if (databaseUrl) creds.databaseUrl = databaseUrl;
    }

    const needsR2 = queues.some((q) =>
        q === "process-modpack-files" ||
        q === "curseforge-import" ||
        q === "backup-operations" ||
        q === "worker-stress-test"
    );
    if (needsR2) {
        const accountId = env("R2_ACCOUNT_ID");
        const bucket = env("R2_BUCKET");
        const accessKeyId = env("WORKER_R2_ACCESS_KEY_ID") || env("R2_ACCESS_KEY_ID");
        const secretAccessKey = env("WORKER_R2_SECRET_ACCESS_KEY") || env("R2_SECRET_ACCESS_KEY");
        if (accountId && bucket && accessKeyId && secretAccessKey) {
            creds.r2 = {
                accountId,
                bucket,
                publicDomain: env("R2_PUBLIC_DOMAIN") || undefined,
                accessKeyId,
                secretAccessKey,
            };
        }
    }

    if (queues.includes("curseforge-import")) {
        const cfKey = env("CURSEFORGE_API_KEY");
        if (cfKey) creds.curseforgeApiKey = cfKey;
    }

    return creds;
}

export function computeEffectiveStatus(worker: typeof workersTable.$inferSelect): WorkerStatus {
    if (worker.revokedAt || worker.desiredState === WorkerDesiredState.REVOKED) {
        return WorkerStatus.REVOKED;
    }
    if (!worker.lastHeartbeatAt) {
        return WorkerStatus.OFFLINE;
    }
    const age = Date.now() - new Date(worker.lastHeartbeatAt).getTime();
    if (age > HEARTBEAT_OFFLINE_THRESHOLD_MS) {
        return WorkerStatus.OFFLINE;
    }
    return worker.status;
}

function sanitizeWorker(worker: typeof workersTable.$inferSelect) {
    const { tokenHash: _hidden, ...rest } = worker;
    return {
        ...rest,
        effectiveStatus: computeEffectiveStatus(worker),
    };
}

function sanitizeEnrollmentToken(token: typeof workerEnrollmentTokensTable.$inferSelect) {
    const { tokenHash: _hidden, ...rest } = token;
    const now = Date.now();
    const expired = new Date(token.expiresAt).getTime() <= now;
    const exhausted = token.useCount >= token.maxUses;
    return {
        ...rest,
        state: token.revokedAt ? "revoked" : expired ? "expired" : exhausted ? "used" : "active",
    };
}

export const workerRegistryService = {
    async recordEvent(
        workerId: string,
        type: string,
        message: string,
        metadata?: Record<string, unknown>,
        actorUserId?: string,
    ): Promise<void> {
        try {
            await db.insert(workerEventsTable).values({
                workerId,
                type,
                message,
                metadata: metadata ?? null,
                actorUserId: actorUserId ?? null,
            });
        } catch (err) {
            console.error("[WORKER_EVENT_WARN]", err);
        }
    },

    async createEnrollmentToken(params: {
        label: string;
        presetQueues: WorkerQueueName[];
        presetProfile: ProfileOverride;
        expiresInMinutes: number;
        maxUses: number;
        createdBy: string;
    }) {
        const { full, prefix, hash } = await generatePrefixedToken(ENROLL_TOKEN_SCHEME);
        const expiresAt = new Date(Date.now() + Math.max(5, Math.min(params.expiresInMinutes, 60 * 24 * 7)) * 60_000);
        const maxUses = Math.max(1, Math.min(params.maxUses, 100));

        const [row] = await db.insert(workerEnrollmentTokensTable).values({
            label: params.label.trim().slice(0, 64),
            prefix,
            tokenHash: hash,
            presetQueues: normalizeQueues(params.presetQueues),
            presetProfile: ALLOWED_PROFILE_OVERRIDES.includes(params.presetProfile) ? params.presetProfile : "auto",
            expiresAt,
            maxUses,
            createdBy: params.createdBy,
        }).returning();

        return {
            token: full,
            record: sanitizeEnrollmentToken(row),
        };
    },

    async listEnrollmentTokens() {
        const rows = await db.select()
            .from(workerEnrollmentTokensTable)
            .orderBy(desc(workerEnrollmentTokensTable.createdAt))
            .limit(100);
        return rows.map(sanitizeEnrollmentToken);
    },

    async revokeEnrollmentToken(id: string) {
        const [updated] = await db.update(workerEnrollmentTokensTable)
            .set({ revokedAt: new Date() })
            .where(eq(workerEnrollmentTokensTable.id, id))
            .returning();
        return updated ? sanitizeEnrollmentToken(updated) : null;
    },

    async enrollWorker(params: {
        enrollToken: string;
        name?: string;
        hostname?: string;
        capabilities?: WorkerCapabilities;
        ipAddress?: string;
    }) {
        const prefix = parsePrefixedToken(params.enrollToken, ENROLL_TOKEN_SCHEME);
        if (!prefix) return null;

        const candidateHash = await sha256Hex(params.enrollToken);
        const [tokenRow] = await db.select()
            .from(workerEnrollmentTokensTable)
            .where(eq(workerEnrollmentTokensTable.prefix, prefix))
            .limit(1);

        if (!tokenRow) return null;
        if (!timingSafeEqual(tokenRow.tokenHash, candidateHash)) return null;
        if (tokenRow.revokedAt) return null;
        if (new Date(tokenRow.expiresAt).getTime() <= Date.now()) return null;
        if (tokenRow.useCount >= tokenRow.maxUses) return null;

        // Consumo atómico para evitar carreras con maxUses=1
        const [consumed] = await db.update(workerEnrollmentTokensTable)
            .set({ useCount: sql`${workerEnrollmentTokensTable.useCount} + 1` })
            .where(
                and(
                    eq(workerEnrollmentTokensTable.id, tokenRow.id),
                    isNull(workerEnrollmentTokensTable.revokedAt),
                    gt(workerEnrollmentTokensTable.expiresAt, new Date()),
                    lt(workerEnrollmentTokensTable.useCount, tokenRow.maxUses),
                ),
            )
            .returning();

        if (!consumed) return null;

        const workerToken = await generatePrefixedToken(WORKER_TOKEN_SCHEME);
        const rawName = (params.name || params.hostname || tokenRow.label || `worker-${workerToken.prefix}`).trim();
        const name = rawName.slice(0, 64);

        const [worker] = await db.insert(workersTable).values({
            name,
            hostname: params.hostname?.slice(0, 128) ?? null,
            tokenPrefix: workerToken.prefix,
            tokenHash: workerToken.hash,
            status: WorkerStatus.IDLE,
            desiredState: WorkerDesiredState.ACTIVE,
            assignedQueues: normalizeQueues(tokenRow.presetQueues),
            activeQueues: [],
            profileOverride: tokenRow.presetProfile || "auto",
            configVersion: 1,
            credentialsVersion: 1,
            lastHeartbeatAt: new Date(),
            ipAddress: params.ipAddress?.slice(0, 64) ?? null,
            capabilities: params.capabilities ?? null,
            createdBy: tokenRow.createdBy,
        }).returning();

        await db.update(workerEnrollmentTokensTable)
            .set({ lastUsedByWorkerId: worker.id })
            .where(eq(workerEnrollmentTokensTable.id, tokenRow.id));

        await workerTokenKV.set(workerToken.prefix, {
            workerId: worker.id,
            tokenHash: workerToken.hash,
            revokedAt: null,
        });

        await this.recordEvent(
            worker.id,
            "enrolled",
            `Worker "${worker.name}" enrolled via token "${tokenRow.label}"`,
            {
                enrollmentTokenId: tokenRow.id,
                presetQueues: worker.assignedQueues,
                presetProfile: worker.profileOverride,
                ipAddress: params.ipAddress ?? null,
            },
            tokenRow.createdBy,
        );

        return {
            workerId: worker.id,
            workerName: worker.name,
            workerToken: workerToken.full,
            assignedQueues: worker.assignedQueues,
            profileOverride: worker.profileOverride,
            configVersion: worker.configVersion,
            credentialsVersion: worker.credentialsVersion,
            heartbeatIntervalSeconds: 30,
        };
    },

    async authenticateWorker(bearer: string): Promise<typeof workersTable.$inferSelect | null> {
        const prefix = parsePrefixedToken(bearer, WORKER_TOKEN_SCHEME);
        if (!prefix) return null;

        const candidateHash = await sha256Hex(bearer);

        const cached = await workerTokenKV.get(prefix);
        if (cached) {
            if (cached.revokedAt) return null;
            if (!timingSafeEqual(cached.tokenHash, candidateHash)) return null;
        }

        const [worker] = await db.select()
            .from(workersTable)
            .where(eq(workersTable.tokenPrefix, prefix))
            .limit(1);

        if (!worker) return null;
        if (!timingSafeEqual(worker.tokenHash, candidateHash)) return null;
        if (worker.revokedAt || worker.desiredState === WorkerDesiredState.REVOKED) {
            await workerTokenKV.set(prefix, {
                workerId: worker.id,
                tokenHash: worker.tokenHash,
                revokedAt: (worker.revokedAt ?? new Date()).toISOString(),
            });
            return null;
        }

        if (!cached) {
            await workerTokenKV.set(prefix, {
                workerId: worker.id,
                tokenHash: worker.tokenHash,
                revokedAt: null,
            });
        }

        return worker;
    },

    async issueCredentials(worker: typeof workersTable.$inferSelect): Promise<ScopedWorkerCredentials> {
        const queues = normalizeQueues(worker.assignedQueues);
        const creds = buildScopedCredentialsFromEnv(queues, worker.credentialsVersion);

        await db.update(workersTable)
            .set({ lastCredentialsFetchedAt: new Date(), updatedAt: new Date() })
            .where(eq(workersTable.id, worker.id));

        await this.recordEvent(
            worker.id,
            "credentials_issued",
            `Runtime credentials issued for queues: ${queues.length ? queues.join(", ") : "(none)"}`,
            {
                credentialsVersion: worker.credentialsVersion,
                queues,
                hasRedis: Boolean(creds.redisUrl),
                hasDb: Boolean(creds.databaseUrl),
                hasR2: Boolean(creds.r2),
                hasCurseForge: Boolean(creds.curseforgeApiKey),
            },
        );

        return creds;
    },

    async processHeartbeat(
        worker: typeof workersTable.$inferSelect,
        payload: {
            status?: string;
            activeQueues?: string[];
            telemetry?: WorkerTelemetry;
            capabilities?: WorkerCapabilities;
            ipAddress?: string;
        },
    ) {
        const validStatuses = new Set<string>(Object.values(WorkerStatus));
        const nextStatus = payload.status && validStatuses.has(payload.status)
            ? payload.status as WorkerStatus
            : WorkerStatus.ONLINE;

        const updates: Record<string, unknown> = {
            status: nextStatus === WorkerStatus.REVOKED ? worker.status : nextStatus,
            lastHeartbeatAt: new Date(),
            updatedAt: new Date(),
        };

        if (Array.isArray(payload.activeQueues)) {
            updates.activeQueues = normalizeQueues(payload.activeQueues);
        }
        if (payload.telemetry) {
            updates.telemetry = payload.telemetry;
        }
        if (payload.capabilities) {
            updates.capabilities = {
                ...(worker.capabilities ?? {}),
                ...payload.capabilities,
            };
        }
        if (payload.ipAddress) {
            updates.ipAddress = payload.ipAddress.slice(0, 64);
        }

        const [updated] = await db.update(workersTable)
            .set(updates as any)
            .where(eq(workersTable.id, worker.id))
            .returning();

        return {
            workerId: updated.id,
            desiredQueues: normalizeQueues(updated.assignedQueues),
            desiredState: updated.desiredState,
            profileOverride: updated.profileOverride as ProfileOverride,
            maxHeavyJobs: updated.maxHeavyJobs,
            downloadConcurrency: updated.downloadConcurrency,
            uploadConcurrency: updated.uploadConcurrency,
            configVersion: updated.configVersion,
            credentialsVersion: updated.credentialsVersion,
            heartbeatIntervalSeconds: 30,
        };
    },

    async listWorkers() {
        const rows = await db.select()
            .from(workersTable)
            .orderBy(desc(workersTable.createdAt));
        return rows.map(sanitizeWorker);
    },

    async getWorkerDetail(workerId: string) {
        const [worker] = await db.select()
            .from(workersTable)
            .where(eq(workersTable.id, workerId))
            .limit(1);
        if (!worker) return null;

        const events = await db.select()
            .from(workerEventsTable)
            .where(eq(workerEventsTable.workerId, workerId))
            .orderBy(desc(workerEventsTable.createdAt))
            .limit(50);

        return {
            worker: sanitizeWorker(worker),
            events,
        };
    },

    async updateWorkerConfig(
        workerId: string,
        patch: {
            name?: string;
            assignedQueues?: string[];
            desiredState?: WorkerDesiredState;
            profileOverride?: ProfileOverride;
            maxHeavyJobs?: number | null;
            downloadConcurrency?: number | null;
            uploadConcurrency?: number | null;
        },
        actorUserId?: string,
    ) {
        const [existing] = await db.select()
            .from(workersTable)
            .where(eq(workersTable.id, workerId))
            .limit(1);
        if (!existing) return null;

        const updates: Record<string, unknown> = {
            updatedAt: new Date(),
            configVersion: existing.configVersion + 1,
        };

        let queuesChanged = false;
        let nextQueues = normalizeQueues(existing.assignedQueues);
        if (patch.assignedQueues !== undefined) {
            nextQueues = normalizeQueues(patch.assignedQueues);
            const prevSorted = [...normalizeQueues(existing.assignedQueues)].sort().join(",");
            const nextSorted = [...nextQueues].sort().join(",");
            queuesChanged = prevSorted !== nextSorted;
            updates.assignedQueues = nextQueues;
            if (queuesChanged) {
                updates.credentialsVersion = existing.credentialsVersion + 1;
            }
        }

        if (patch.name !== undefined && patch.name.trim().length > 0) {
            updates.name = patch.name.trim().slice(0, 64);
        }
        if (patch.desiredState !== undefined && Object.values(WorkerDesiredState).includes(patch.desiredState)) {
            updates.desiredState = patch.desiredState;
            if (patch.desiredState === WorkerDesiredState.REVOKED) {
                updates.revokedAt = new Date();
                updates.status = WorkerStatus.REVOKED;
            }
        }
        if (patch.profileOverride !== undefined && ALLOWED_PROFILE_OVERRIDES.includes(patch.profileOverride)) {
            updates.profileOverride = patch.profileOverride;
        }
        if (patch.maxHeavyJobs !== undefined) updates.maxHeavyJobs = patch.maxHeavyJobs;
        if (patch.downloadConcurrency !== undefined) updates.downloadConcurrency = patch.downloadConcurrency;
        if (patch.uploadConcurrency !== undefined) updates.uploadConcurrency = patch.uploadConcurrency;

        const [updated] = await db.update(workersTable)
            .set(updates as any)
            .where(eq(workersTable.id, workerId))
            .returning();

        if (patch.desiredState === WorkerDesiredState.REVOKED) {
            await workerTokenKV.delete(existing.tokenPrefix);
        }

        if (queuesChanged) {
            await this.recordEvent(
                workerId,
                "queues_updated",
                `Queues updated to: ${nextQueues.length ? nextQueues.join(", ") : "(none)"}`,
                { previous: existing.assignedQueues, next: nextQueues },
                actorUserId,
            );
        } else if (patch.desiredState || patch.profileOverride !== undefined) {
            await this.recordEvent(
                workerId,
                "state_updated",
                `Config updated (state=${updated.desiredState}, profile=${updated.profileOverride})`,
                { patch },
                actorUserId,
            );
        }

        return sanitizeWorker(updated);
    },

    async rotateWorkerCredentials(workerId: string, actorUserId?: string) {
        const [existing] = await db.select()
            .from(workersTable)
            .where(eq(workersTable.id, workerId))
            .limit(1);
        if (!existing) return null;

        const [updated] = await db.update(workersTable)
            .set({
                credentialsVersion: existing.credentialsVersion + 1,
                updatedAt: new Date(),
            })
            .where(eq(workersTable.id, workerId))
            .returning();

        await this.recordEvent(
            workerId,
            "credentials_rotated",
            `Credentials rotation requested (v${updated.credentialsVersion})`,
            { credentialsVersion: updated.credentialsVersion },
            actorUserId,
        );

        return sanitizeWorker(updated);
    },

    async revokeWorker(workerId: string, actorUserId?: string) {
        const [existing] = await db.select()
            .from(workersTable)
            .where(eq(workersTable.id, workerId))
            .limit(1);
        if (!existing) return null;

        const [updated] = await db.update(workersTable)
            .set({
                revokedAt: new Date(),
                desiredState: WorkerDesiredState.REVOKED,
                status: WorkerStatus.REVOKED,
                configVersion: existing.configVersion + 1,
                updatedAt: new Date(),
            })
            .where(eq(workersTable.id, workerId))
            .returning();

        await workerTokenKV.set(existing.tokenPrefix, {
            workerId: existing.id,
            tokenHash: existing.tokenHash,
            revokedAt: updated.revokedAt!.toISOString(),
        });

        await this.recordEvent(
            workerId,
            "revoked",
            `Worker "${existing.name}" revoked`,
            undefined,
            actorUserId,
        );

        return sanitizeWorker(updated);
    },

    async deleteWorker(workerId: string) {
        const [existing] = await db.select()
            .from(workersTable)
            .where(eq(workersTable.id, workerId))
            .limit(1);
        if (!existing) return null;
        await workerTokenKV.delete(existing.tokenPrefix);
        await db.delete(workersTable).where(eq(workersTable.id, workerId));
        return true;
    },

    async getQueueStats(): Promise<QueueCountsSummary[]> {
        const results: QueueCountsSummary[] = [];
        for (const queueName of WORKER_QUEUE_NAMES) {
            try {
                const counts = await getQueueByName(queueName).getJobCounts(
                    "waiting",
                    "active",
                    "completed",
                    "failed",
                    "delayed",
                    "paused",
                );
                results.push({
                    queue: queueName,
                    waiting: counts.waiting ?? 0,
                    active: counts.active ?? 0,
                    completed: counts.completed ?? 0,
                    failed: counts.failed ?? 0,
                    delayed: counts.delayed ?? 0,
                    paused: counts.paused ?? 0,
                });
            } catch {
                results.push({
                    queue: queueName,
                    waiting: 0,
                    active: 0,
                    completed: 0,
                    failed: 0,
                    delayed: 0,
                    paused: 0,
                });
            }
        }
        return results;
    },
};
