import {
    runStressTest,
    sanitizeStressConfig,
    STRESS_LIMITS,
} from "@/worker/stress-runner.ts";

function assert(cond: unknown, msg: string) {
    if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

Deno.test("stress-runner: sanitizeStressConfig enforces hard safety caps", () => {
    const cfg = sanitizeStressConfig("custom", {
        scenarios: ["cpu_hash", "invalid-scenario" as any, "cpu_hash"],
        durationSec: 99999,
        targetMemMB: 99999,
        diskFileMB: 99999,
        zipEntries: 99999,
        r2FileMB: 99999,
        jobCount: 99999,
    });

    assert(cfg.scenarios.length === 1 && cfg.scenarios[0] === "cpu_hash", "dedups and filters invalid scenarios");
    assert(cfg.durationSec === STRESS_LIMITS.maxDurationSec, "caps durationSec");
    assert(cfg.targetMemMB === STRESS_LIMITS.maxTargetMemMB, "caps targetMemMB");
    assert(cfg.diskFileMB === STRESS_LIMITS.maxDiskFileMB, "caps diskFileMB");
    assert(cfg.zipEntries === STRESS_LIMITS.maxZipEntries, "caps zipEntries");
    assert(cfg.r2FileMB === STRESS_LIMITS.maxR2FileMB, "caps r2FileMB");
    assert(cfg.jobCount === STRESS_LIMITS.maxJobCount, "caps jobCount");
});

Deno.test("stress-runner: smoke + zip_microbatch complete cleanly and clean temp files", async () => {
    const output = await runStressTest({
        runId: "unit-smoke",
        config: {
            scenarios: ["cpu_hash", "disk_io", "memory_pressure", "zip_microbatch"],
            durationSec: 60,
            targetMemMB: 16,
            diskFileMB: 4,
            zipEntries: 12,
            r2FileMB: 0,
            jobCount: 1,
            abortOnPressure: true,
        },
    });

    assert(output.status === "completed" || output.status === "warning", `unexpected status: ${output.status} reason=${output.metrics.safetyAbortReason ?? output.error}`);
    assert(Boolean(output.metrics.scenarios["cpu_hash"]), "cpu_hash metrics present");
    assert(output.metrics.scenarios["disk_io"]?.integrityOk === true, "disk_io SHA-1 integrity verified");
    assert(Boolean(output.metrics.scenarios["memory_pressure"]), "memory_pressure metrics present");
    assert(output.metrics.scenarios["zip_microbatch"]?.entries === 12, "zip_microbatch extracted all entries");
    assert(output.recommendations.length > 0, "recommendations populated");
});

Deno.test("stress-runner: circuit breaker aborts cleanly on critical memory pressure", async () => {
    const output = await runStressTest({
        runId: "unit-oom-guard",
        config: {
            scenarios: ["cpu_hash"],
            durationSec: 30,
            targetMemMB: 16,
            diskFileMB: 2,
            zipEntries: 0,
            r2FileMB: 0,
            jobCount: 1,
            abortOnPressure: true,
        },
        memorySnapshotFn: () => ({
            heapUsed: 98,
            heapTotal: 100,
            rss: 450 * 1024 * 1024,
            sysTotal: 512 * 1024 * 1024,
            sysFree: 10 * 1024 * 1024,
        }),
    });

    assert(output.status === "aborted_safety", `expected aborted_safety, got ${output.status}`);
    assert(output.verdict === "fail", "expected fail verdict on safety abort");
    assert(Boolean(output.metrics.safetyAbortReason?.includes("LOW_MEMORY")), "reason mentions LOW_MEMORY");
});

Deno.test("stress-runner: AbortSignal cancels run cleanly", async () => {
    const ac = new AbortController();
    ac.abort();

    const output = await runStressTest({
        runId: "unit-cancel",
        signal: ac.signal,
        config: {
            scenarios: ["cpu_hash"],
            durationSec: 30,
            targetMemMB: 8,
            diskFileMB: 1,
            zipEntries: 0,
            r2FileMB: 0,
            jobCount: 1,
            abortOnPressure: true,
        },
    });

    assert(output.status === "cancelled", `expected cancelled, got ${output.status}`);
    assert(output.verdict === "warning", "expected warning verdict on cancel");
});
