/**
 * runtime-config.ts — Almacén en memoria (solo RAM) para credenciales y
 * configuración entregadas en runtime por el control plane de enrollment.
 *
 * Nunca escribe secretos en disco ni en variables de entorno del proceso.
 * Cuando un campo no está definido en runtime, los consumidores (db, redis,
 * r2, curseforge) hacen fallback transparente a `Deno.env`.
 */

export interface RuntimeR2Config {
    accountId: string;
    bucket: string;
    publicDomain?: string;
    accessKeyId: string;
    secretAccessKey: string;
}

export interface WorkerRuntimeConfig {
    workerId?: string;
    workerName?: string;
    databaseUrl?: string;
    dbDriver?: "pg" | "neon";
    redisUrl?: string;
    r2?: RuntimeR2Config;
    curseforgeApiKey?: string;
    credentialsVersion?: number;
    fetchedAt?: number;
    expiresInSeconds?: number;
}

let state: WorkerRuntimeConfig = {};

export function getRuntimeConfig(): WorkerRuntimeConfig {
    return state;
}

export function setRuntimeConfig(partial: Partial<WorkerRuntimeConfig>): void {
    state = {
        ...state,
        ...partial,
    };
}

export function getRuntimeEnv(key: string): string | undefined {
    switch (key) {
        case "DATABASE_URL":
            return state.databaseUrl ?? safeEnvGet("DATABASE_URL");
        case "DB_DRIVER":
            return state.dbDriver ?? safeEnvGet("DB_DRIVER");
        case "REDIS_URL":
            return state.redisUrl ?? safeEnvGet("REDIS_URL");
        case "R2_ACCOUNT_ID":
            return state.r2?.accountId ?? safeEnvGet("R2_ACCOUNT_ID");
        case "R2_BUCKET":
            return state.r2?.bucket ?? safeEnvGet("R2_BUCKET");
        case "R2_PUBLIC_DOMAIN":
            return state.r2?.publicDomain ?? safeEnvGet("R2_PUBLIC_DOMAIN");
        case "R2_ACCESS_KEY_ID":
            return state.r2?.accessKeyId ?? safeEnvGet("R2_ACCESS_KEY_ID");
        case "R2_SECRET_ACCESS_KEY":
            return state.r2?.secretAccessKey ?? safeEnvGet("R2_SECRET_ACCESS_KEY");
        case "CURSEFORGE_API_KEY":
            return state.curseforgeApiKey ?? safeEnvGet("CURSEFORGE_API_KEY");
        default:
            return safeEnvGet(key);
    }
}

export function clearRuntimeSecrets(): void {
    state = {
        workerId: state.workerId,
        workerName: state.workerName,
    };
}

function safeEnvGet(key: string): string | undefined {
    try {
        return Deno.env.get(key);
    } catch {
        return undefined;
    }
}
