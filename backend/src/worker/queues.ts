import { Queue } from 'bullmq'
import { getRedisConnection } from '@/services/redis.ts'

export const WORKER_QUEUE_NAMES = [
    "process-modpack-files",
    "curseforge-import",
    "backup-operations",
    "worker-stress-test",
] as const;

export type WorkerQueueName = typeof WORKER_QUEUE_NAMES[number];

export function isValidQueueName(value: string): value is WorkerQueueName {
    return (WORKER_QUEUE_NAMES as readonly string[]).includes(value);
}

let _processQueue: Queue | null = null;
let _curseQueue: Queue | null = null;
let _backupQueue: Queue | null = null;
let _stressQueue: Queue | null = null;

export async function resetQueues(): Promise<void> {
    const toClose = [_processQueue, _curseQueue, _backupQueue, _stressQueue].filter((q): q is Queue => q !== null);
    _processQueue = null;
    _curseQueue = null;
    _backupQueue = null;
    _stressQueue = null;
    await Promise.allSettled(toClose.map((q) => q.close()));
}

export function getQueueByName(name: WorkerQueueName): Queue {
    switch (name) {
        case "process-modpack-files":
            return getProcessModpackFilesQueue();
        case "curseforge-import":
            return getCurseForgeImportQueue();
        case "backup-operations":
            return getBackupOperationsQueue();
        case "worker-stress-test":
            return getStressTestQueue();
    }
}

export function getProcessModpackFilesQueue(): Queue {
    if (!_processQueue) {
        _processQueue = new Queue('process-modpack-files', {
            connection: getRedisConnection() as any,
            defaultJobOptions: {
                removeOnComplete: true,
                removeOnFail: { age: 3600 * 24 * 3, count: 100 },
                delay: 5_000,
                attempts: 3,
                backoff: { type: 'exponential', delay: 5_000 },
            },
        });
    }
    return _processQueue;
}

export function getCurseForgeImportQueue(): Queue {
    if (!_curseQueue) {
        _curseQueue = new Queue('curseforge-import', {
            connection: getRedisConnection() as any,
            defaultJobOptions: {
                removeOnComplete: true,
                removeOnFail: { age: 3600 * 24 * 3, count: 100 },
                delay: 5_000,
                attempts: 3,
                backoff: { type: 'exponential', delay: 5_000 },
            },
        });
    }
    return _curseQueue;
}

export function getBackupOperationsQueue(): Queue {
    if (!_backupQueue) {
        _backupQueue = new Queue('backup-operations', {
            connection: getRedisConnection() as any,
            defaultJobOptions: {
                removeOnComplete: { age: 3600 * 24, count: 50 },
                removeOnFail: { age: 3600 * 24 * 7, count: 20 },
                attempts: 1,
            },
        });
    }
    return _backupQueue;
}

export function getStressTestQueue(): Queue {
    if (!_stressQueue) {
        _stressQueue = new Queue('worker-stress-test', {
            connection: getRedisConnection() as any,
            defaultJobOptions: {
                removeOnComplete: { age: 3600, count: 100 },
                removeOnFail: { age: 3600 * 6, count: 50 },
                attempts: 1,
            },
        });
    }
    return _stressQueue;
}

// Compat lazy: importar este módulo ya NO abre Redis ni crea Queues.
// La creación real ocurre en el primer `add/getJob/...`.
function lazyQueue(getter: () => Queue): Queue {
    return new Proxy({} as Queue, {
        get(_t, prop) {
            const q = getter() as unknown as Record<string | symbol, unknown>;
            const v = q[prop as string];
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(q) : v;
        },
    });
}

export const ProcessModpackFilesQueue: Queue = lazyQueue(getProcessModpackFilesQueue);
export const CurseForgeImportQueue: Queue = lazyQueue(getCurseForgeImportQueue);
export const BackupOperationsQueue: Queue = lazyQueue(getBackupOperationsQueue);
export const StressTestQueue: Queue = lazyQueue(getStressTestQueue);
