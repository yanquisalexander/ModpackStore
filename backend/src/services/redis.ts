import { Redis } from "ioredis";
import { getRuntimeEnv } from "@/worker/runtime-config.ts";

let _redis: Redis | null = null;
let _currentRedisUrl: string | null = null;

function resolveRedisUrl(): string {
    return getRuntimeEnv("REDIS_URL") || "redis://localhost:6379";
}

function buildRedis(url: string): Redis {
    return new Redis(url, {
        maxRetriesPerRequest: null,
        lazyConnect: true,
        enableReadyCheck: false,
        retryStrategy: (times) => Math.min(times * 200, 5000),
    });
}

/**
 * Lazy singleton: no abre conexión en import (clave en serverless Free Tier).
 * Cada isolate solo conecta cuando realmente encola o consume un job.
 */
export function getRedisConnection(): Redis {
    const url = resolveRedisUrl();
    if (!_redis) {
        _redis = buildRedis(url);
        _currentRedisUrl = url;
    }
    return _redis;
}

/**
 * Configura (o rota) la URL de Redis en runtime.
 * Devuelve true si la conexión cambió y requiere recrear BullMQ Workers/Queues.
 */
export async function configureRedis(redisUrl: string): Promise<boolean> {
    if (_redis && _currentRedisUrl === redisUrl) return false;
    await resetRedisConnection();
    _redis = buildRedis(redisUrl);
    _currentRedisUrl = redisUrl;
    return true;
}

export async function resetRedisConnection(): Promise<void> {
    const old = _redis;
    _redis = null;
    _currentRedisUrl = null;
    if (old) {
        try {
            await old.quit();
        } catch {
            old.disconnect();
        }
    }
}

export function getConfiguredRedisUrl(): string {
    return _currentRedisUrl ?? resolveRedisUrl();
}

/**
 * Compat: acceso lazy vía Proxy para no romper `worker.tsx`.
 * El `new Redis()` real solo ocurre en el primer uso.
 */
export const redisConnection: Redis = new Proxy({} as Redis, {
    get(_t, prop) {
        const conn = getRedisConnection() as unknown as Record<string | symbol, unknown>;
        const v = conn[prop as string];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(conn) : v;
    },
});