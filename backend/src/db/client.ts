import { drizzle as drizzleNeon } from "drizzle-orm/neon-http";
import { neon } from "@neondatabase/serverless";
import { getRuntimeEnv } from "@/worker/runtime-config.ts";

let _db: any = null;
let _pool: { end: () => Promise<void> } | null = null;
let _currentUrl: string | null = null;

async function createDbInstance(databaseUrl: string, driverOverride?: string) {
    const useNeon = (driverOverride ?? Deno.env.get("DB_DRIVER")) === "neon";
    if (useNeon) {
        return { instance: drizzleNeon(neon(databaseUrl)), pool: null };
    }
    const [{ drizzle: drizzlePg }, { default: pg }] = await Promise.all([
        import("drizzle-orm/node-postgres"),
        import("pg"),
    ]);
    const pool = new pg.Pool({ connectionString: databaseUrl });
    return { instance: drizzlePg(pool), pool };
}

/**
 * Configura (o rota) la conexión a PostgreSQL en runtime.
 * Seguro de llamar múltiples veces: si la URL no cambió, no recrea el pool.
 */
export async function configureDatabase(databaseUrl: string, driverOverride?: "pg" | "neon"): Promise<void> {
    if (_db && _currentUrl === databaseUrl) return;
    const oldPool = _pool;
    const { instance, pool } = await createDbInstance(databaseUrl, driverOverride);
    _db = instance;
    _pool = pool;
    _currentUrl = databaseUrl;
    if (oldPool) {
        await oldPool.end().catch(() => {});
    }
}

export async function closeDatabase(): Promise<void> {
    const oldPool = _pool;
    _pool = null;
    _db = null;
    _currentUrl = null;
    if (oldPool) {
        await oldPool.end().catch(() => {});
    }
}

export function isDatabaseConfigured(): boolean {
    return _db !== null;
}

// Compatibilidad: en modo server o worker legacy (DATABASE_URL presente en env),
// inicializa en arranque igual que antes. En modo enrollment (sin DATABASE_URL en env),
// no lanza al importar; se inicializa vía configureDatabase() al recibir credenciales.
const initialUrl = getRuntimeEnv("DATABASE_URL");
if (initialUrl) {
    const { instance, pool } = await createDbInstance(initialUrl);
    _db = instance;
    _pool = pool;
    _currentUrl = initialUrl;
}

function getDbInstance(): any {
    if (!_db) {
        throw new Error("Database is not configured yet (waiting for runtime credentials or DATABASE_URL).");
    }
    return _db;
}

export const db: ReturnType<typeof drizzleNeon> = new Proxy({} as ReturnType<typeof drizzleNeon>, {
    get(_target, prop) {
        const instance = getDbInstance();
        const value = instance[prop];
        return typeof value === "function" ? value.bind(instance) : value;
    },
});
