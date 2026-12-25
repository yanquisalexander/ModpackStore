import { Hono } from "@hono/hono";
import type { Context } from "@hono/hono";
import { requireAuth, requireAdmin } from "@/auth/middleware.ts";
import {
    workerRegistryService,
    normalizeQueues,
    ALLOWED_PROFILE_OVERRIDES,
    type ProfileOverride,
} from "@/services/worker-registry.service.ts";
import { workerStressService } from "@/services/worker-stress.service.ts";
import type { StressPresetName } from "@/worker/stress-runner.ts";
import { WorkerDesiredState } from "@/db/schema.ts";
import { WORKER_QUEUE_NAMES } from "@/worker/queues.ts";

const app = new Hono();

app.use("*", requireAuth, requireAdmin);

const DEFAULT_INSTALLER_URL =
    Deno.env.get("WORKER_INSTALLER_URL") ||
    "https://github.com/yanquisalexander/ModpackStore/releases/download/worker-latest/install-worker.sh";

/**
 * GET /
 * Lista todos los workers registrados y su estado efectivo + resumen de colas.
 */
app.get("/", async (c: Context) => {
    const [workers, queues] = await Promise.all([
        workerRegistryService.listWorkers(),
        workerRegistryService.getQueueStats(),
    ]);

    return c.json({
        success: true,
        data: {
            workers,
            queues,
            availableQueues: WORKER_QUEUE_NAMES,
            installerUrl: DEFAULT_INSTALLER_URL,
        },
    });
});

/**
 * GET /queues
 * Contadores live de las colas BullMQ.
 */
app.get("/queues", async (c: Context) => {
    const queues = await workerRegistryService.getQueueStats();
    return c.json({ success: true, data: queues });
});

/**
 * GET /enrollment-tokens
 * Lista los tokens de enrollment (sin exponer su secreto/hash).
 */
app.get("/enrollment-tokens", async (c: Context) => {
    const tokens = await workerRegistryService.listEnrollmentTokens();
    return c.json({ success: true, data: tokens });
});

/**
 * POST /enrollment-tokens
 * Crea un token de un solo uso (o N usos) para enrolar workers remotos.
 */
app.post("/enrollment-tokens", async (c: Context) => {
    const body = await c.req.json().catch(() => ({}));
    const label = typeof body.label === "string" && body.label.trim().length > 0
        ? body.label.trim()
        : `worker-${new Date().toISOString().slice(0, 10)}`;

    const presetQueues = normalizeQueues(body.presetQueues);
    const presetProfile = ALLOWED_PROFILE_OVERRIDES.includes(body.presetProfile)
        ? body.presetProfile as ProfileOverride
        : "auto";
    const expiresInMinutes = Number.isFinite(Number(body.expiresInMinutes))
        ? Number(body.expiresInMinutes)
        : 60;
    const maxUses = Number.isFinite(Number(body.maxUses))
        ? Number(body.maxUses)
        : 1;

    const userId = (c as any).get("userId") as string;
    const { token, record } = await workerRegistryService.createEnrollmentToken({
        label,
        presetQueues,
        presetProfile,
        expiresInMinutes,
        maxUses,
        createdBy: userId,
    });

    // Determina la URL pública del API para el one-liner de instalación
    const forwardedProto = c.req.header("x-forwarded-proto");
    const forwardedHost = c.req.header("x-forwarded-host") || c.req.header("host");
    const inferredOrigin = forwardedHost
        ? `${forwardedProto || "https"}://${forwardedHost}`
        : new URL(c.req.url).origin;
    const controlUrl = (Deno.env.get("PUBLIC_API_URL") || inferredOrigin).replace(/\/+$/, "");

    const installCommand =
        `curl -fsSL "${DEFAULT_INSTALLER_URL}" | sudo bash -s -- --control-url "${controlUrl}" --enroll-token "${token}"`;
    const installDockerCommand = `${installCommand} --docker`;

    return c.json({
        success: true,
        data: {
            token,
            record,
            controlUrl,
            installCommand,
            installDockerCommand,
        },
    }, 201);
});

/**
 * DELETE /enrollment-tokens/:id
 * Revoca un token de enrollment.
 */
app.delete("/enrollment-tokens/:id", async (c: Context) => {
    const id = c.req.param("id")!;
    const revoked = await workerRegistryService.revokeEnrollmentToken(id);
    if (!revoked) {
        return c.json({ success: false, error: "Enrollment token not found" }, 404);
    }
    return c.json({ success: true, data: revoked });
});

/**
 * GET /stress-tests
 * Lista ejecuciones de pruebas de estrés y presets disponibles.
 */
app.get("/stress-tests", async (c: Context) => {
    const runs = await workerStressService.listRuns(40);
    return c.json({
        success: true,
        data: {
            runs,
            presets: workerStressService.listPresets(),
        },
    });
});

/**
 * POST /stress-tests
 * Crea y dispara una prueba de estrés (targeted a un worker o ráfaga fleet).
 */
app.post("/stress-tests", async (c: Context) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = (c as any).get("userId") as string;

    try {
        const run = await workerStressService.createStressRun(
            {
                mode: body.mode === "fleet" ? "fleet" : "targeted",
                targetWorkerId: typeof body.targetWorkerId === "string" ? body.targetWorkerId : null,
                preset: (typeof body.preset === "string" ? body.preset : "smoke") as StressPresetName,
                config: body.config && typeof body.config === "object" ? body.config : undefined,
            },
            userId,
        );
        return c.json({ success: true, data: run }, 201);
    } catch (err) {
        return c.json({ success: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
});

/**
 * GET /stress-tests/:runId
 */
app.get("/stress-tests/:runId", async (c: Context) => {
    const run = await workerStressService.getRun(c.req.param("runId")!);
    if (!run) {
        return c.json({ success: false, error: "Stress test run not found" }, 404);
    }
    return c.json({ success: true, data: run });
});

/**
 * POST /stress-tests/:runId/cancel
 */
app.post("/stress-tests/:runId/cancel", async (c: Context) => {
    const updated = await workerStressService.cancelRun(c.req.param("runId")!);
    if (!updated) {
        return c.json({ success: false, error: "Stress test run not found" }, 404);
    }
    return c.json({ success: true, data: updated });
});

/**
 * DELETE /stress-tests/:runId
 */
app.delete("/stress-tests/:runId", async (c: Context) => {
    const ok = await workerStressService.deleteRun(c.req.param("runId")!);
    if (!ok) {
        return c.json({ success: false, error: "Stress test run not found" }, 404);
    }
    return c.json({ success: true });
});

/**
 * GET /:id
 * Detalle de un worker + últimos eventos.
 */
app.get("/:id", async (c: Context) => {
    const id = c.req.param("id")!;
    const detail = await workerRegistryService.getWorkerDetail(id);
    if (!detail) {
        return c.json({ success: false, error: "Worker not found" }, 404);
    }
    return c.json({ success: true, data: detail });
});

/**
 * PATCH /:id
 * Actualiza colas asignadas, estado deseado, perfil o concurrencia en caliente.
 */
app.patch("/:id", async (c: Context) => {
    const id = c.req.param("id")!;
    const body = await c.req.json().catch(() => ({}));
    const userId = (c as any).get("userId") as string;

    const patch: Parameters<typeof workerRegistryService.updateWorkerConfig>[1] = {};

    if (typeof body.name === "string") patch.name = body.name;
    if (Array.isArray(body.assignedQueues)) patch.assignedQueues = body.assignedQueues;
    if (typeof body.desiredState === "string" && Object.values(WorkerDesiredState).includes(body.desiredState)) {
        patch.desiredState = body.desiredState as WorkerDesiredState;
    }
    if (typeof body.profileOverride === "string" && ALLOWED_PROFILE_OVERRIDES.includes(body.profileOverride)) {
        patch.profileOverride = body.profileOverride as ProfileOverride;
    }
    if (body.maxHeavyJobs === null || Number.isInteger(body.maxHeavyJobs)) {
        patch.maxHeavyJobs = body.maxHeavyJobs;
    }
    if (body.downloadConcurrency === null || Number.isInteger(body.downloadConcurrency)) {
        patch.downloadConcurrency = body.downloadConcurrency;
    }
    if (body.uploadConcurrency === null || Number.isInteger(body.uploadConcurrency)) {
        patch.uploadConcurrency = body.uploadConcurrency;
    }

    const updated = await workerRegistryService.updateWorkerConfig(id, patch, userId);
    if (!updated) {
        return c.json({ success: false, error: "Worker not found" }, 404);
    }
    return c.json({ success: true, data: updated });
});

/**
 * POST /:id/rotate-credentials
 * Fuerza al worker a renovar sus credenciales en runtime en el siguiente heartbeat.
 */
app.post("/:id/rotate-credentials", async (c: Context) => {
    const id = c.req.param("id")!;
    const userId = (c as any).get("userId") as string;
    const updated = await workerRegistryService.rotateWorkerCredentials(id, userId);
    if (!updated) {
        return c.json({ success: false, error: "Worker not found" }, 404);
    }
    return c.json({ success: true, data: updated });
});

/**
 * POST /:id/revoke
 * Revoca el acceso del worker de forma inmediata.
 */
app.post("/:id/revoke", async (c: Context) => {
    const id = c.req.param("id")!;
    const userId = (c as any).get("userId") as string;
    const updated = await workerRegistryService.revokeWorker(id, userId);
    if (!updated) {
        return c.json({ success: false, error: "Worker not found" }, 404);
    }
    return c.json({ success: true, data: updated });
});

/**
 * DELETE /:id
 * Elimina un worker del registro.
 */
app.delete("/:id", async (c: Context) => {
    const id = c.req.param("id")!;
    const ok = await workerRegistryService.deleteWorker(id);
    if (!ok) {
        return c.json({ success: false, error: "Worker not found" }, 404);
    }
    return c.json({ success: true, message: "Worker deleted" });
});

export default app;
