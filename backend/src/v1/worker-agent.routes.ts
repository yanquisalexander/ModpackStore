import { Hono } from "@hono/hono";
import type { Context } from "@hono/hono";
import { workerRegistryService } from "@/services/worker-registry.service.ts";
import { type workersTable } from "@/db/schema.ts";

const app = new Hono();

function extractBearer(c: Context): string | null {
    const header = c.req.header("Authorization");
    if (!header || !header.startsWith("Bearer ")) return null;
    return header.slice("Bearer ".length).trim();
}

function getClientIp(c: Context): string | undefined {
    const xff = c.req.header("x-forwarded-for");
    if (xff) return xff.split(",")[0]?.trim();
    return c.req.header("x-real-ip") || undefined;
}

async function requireWorkerAuth(c: Context): Promise<typeof workersTable.$inferSelect | Response> {
    const bearer = extractBearer(c);
    if (!bearer) {
        return c.json({ error: "Missing worker bearer token" }, 401);
    }
    const worker = await workerRegistryService.authenticateWorker(bearer);
    if (!worker) {
        return c.json({ error: "Invalid or revoked worker token" }, 401);
    }
    return worker;
}

/**
 * POST /enroll
 * Canjea un token de enrollment `mpe_...` (de un uso) por un token persistente `mpw_...`.
 */
app.post("/enroll", async (c: Context) => {
    const body = await c.req.json().catch(() => ({}));
    const enrollToken = (typeof body.enrollToken === "string" ? body.enrollToken : extractBearer(c))?.trim();

    if (!enrollToken) {
        return c.json({ error: "enrollToken is required" }, 400);
    }

    const result = await workerRegistryService.enrollWorker({
        enrollToken,
        name: typeof body.name === "string" ? body.name : undefined,
        hostname: typeof body.hostname === "string" ? body.hostname : undefined,
        capabilities: body.capabilities && typeof body.capabilities === "object" ? body.capabilities : undefined,
        ipAddress: getClientIp(c),
    });

    if (!result) {
        return c.json({ error: "Invalid, expired, revoked, or exhausted enrollment token" }, 401);
    }

    return c.json({ success: true, data: result }, 201);
});

/**
 * POST /credentials
 * Devuelve credenciales en runtime acotadas a las colas asignadas al worker.
 * Las credenciales deben mantenerse SOLO en memoria RAM en el worker.
 */
app.post("/credentials", async (c: Context) => {
    const auth = await requireWorkerAuth(c);
    if (auth instanceof Response) return auth;

    c.header("Cache-Control", "no-store, no-cache, must-revalidate, private");
    const creds = await workerRegistryService.issueCredentials(auth);
    return c.json({ success: true, data: creds });
});

/**
 * POST /heartbeat
 * El worker reporta telemetría y recibe el estado deseado (colas, perfil, rotación).
 */
app.post("/heartbeat", async (c: Context) => {
    const auth = await requireWorkerAuth(c);
    if (auth instanceof Response) return auth;

    const body = await c.req.json().catch(() => ({}));
    const directive = await workerRegistryService.processHeartbeat(auth, {
        status: typeof body.status === "string" ? body.status : undefined,
        activeQueues: Array.isArray(body.activeQueues) ? body.activeQueues : undefined,
        telemetry: body.telemetry && typeof body.telemetry === "object" ? body.telemetry : undefined,
        capabilities: body.capabilities && typeof body.capabilities === "object" ? body.capabilities : undefined,
        ipAddress: getClientIp(c),
    });

    return c.json({ success: true, data: directive });
});

/**
 * POST /events
 * Permite al worker reportar eventos relevantes (LOW_MEMORY, LOW_DISK, error de cola, etc.).
 */
app.post("/events", async (c: Context) => {
    const auth = await requireWorkerAuth(c);
    if (auth instanceof Response) return auth;

    const body = await c.req.json().catch(() => ({}));
    const type = typeof body.type === "string" ? body.type.slice(0, 48) : "info";
    const message = typeof body.message === "string" ? body.message.slice(0, 500) : "";
    const metadata = body.metadata && typeof body.metadata === "object" ? body.metadata : undefined;

    await workerRegistryService.recordEvent(auth.id, type, message, metadata);
    return c.json({ success: true });
});

export default app;
