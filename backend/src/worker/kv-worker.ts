import { getKv } from "@/db/kv.ts";

const WORKER_TOKEN_PREFIX = "worker_tokens" as const;
// Short TTL: workers can be revoked immediately from the Admin UI.
const WORKER_TOKEN_TTL_MS = 2 * 60 * 1000;

export interface WorkerTokenCache {
    workerId: string;
    tokenHash: string;
    revokedAt: string | null;
}

export const workerTokenKV = {
    async get(prefix: string): Promise<WorkerTokenCache | null> {
        try {
            const kv = await getKv();
            const result = await kv.get<WorkerTokenCache>([WORKER_TOKEN_PREFIX, prefix]);
            return result.value;
        } catch {
            return null;
        }
    },

    async set(prefix: string, value: WorkerTokenCache): Promise<void> {
        try {
            const kv = await getKv();
            await kv.set([WORKER_TOKEN_PREFIX, prefix], value, { expireIn: WORKER_TOKEN_TTL_MS });
        } catch {
            // best effort cache
        }
    },

    async delete(prefix: string): Promise<void> {
        try {
            const kv = await getKv();
            await kv.delete([WORKER_TOKEN_PREFIX, prefix]);
        } catch {
            // best effort cache
        }
    },
};
