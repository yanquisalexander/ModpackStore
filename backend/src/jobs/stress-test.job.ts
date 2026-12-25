import type { Job } from "bullmq";
import { log } from "@/lib/logger.ts";
import { runStressTest, type StressTestConfig } from "@/worker/stress-runner.ts";
import { workerStressService } from "@/services/worker-stress.service.ts";
import { isDatabaseConfigured } from "@/db/client.ts";

export const QUEUE_NAME = "worker-stress-test";

export async function stressTestJob(job: Job): Promise<void> {
    const data = job.data as {
        runId: string;
        index: number;
        total: number;
        enqueuedAt: number;
        config: StressTestConfig;
    };

    const queueLatencyMs = Math.max(0, Date.now() - (data.enqueuedAt || Date.now()));
    const workerTag = (() => {
        try { return Deno.hostname(); } catch { return "worker"; }
    })();

    log(`[STRESS:${data.runId}] Job ${data.index + 1}/${data.total} started (queue latency ${queueLatencyMs}ms)`);

    const output = await runStressTest({
        runId: `${data.runId}-${data.index}`,
        config: {
            ...data.config,
            // Evitar que una ráfaga de 50 jobs multiplique 50x la subida R2 o RAM
            r2FileMB: 0,
            scenarios: data.config.scenarios.filter((s) => s !== "r2_multipart"),
        },
    });

    if (isDatabaseConfigured()) {
        await workerStressService.recordFleetJobResult({
            runId: data.runId,
            workerTag,
            latencyMs: queueLatencyMs,
            durationMs: output.metrics.durationMs,
            peakRssBytes: output.metrics.peakRssBytes,
            status: output.status,
        });
    }

    log(`[STRESS:${data.runId}] Job ${data.index + 1}/${data.total} finished (${output.status}, ${output.metrics.durationMs}ms)`);
}
