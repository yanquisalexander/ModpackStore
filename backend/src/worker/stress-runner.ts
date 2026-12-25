/**
 * stress-runner.ts — Ejecutor reutilizable y seguro de pruebas de estrés
 * y benchmarks para workers (standalone CLI, heartbeat dirigido y cola fleet).
 *
 * Aislamiento garantizado:
 *   - No toca tablas de negocio ni colas de producción.
 *   - Temporales locales siempre con prefijo `stress_` en `getWorkerTempDir()`.
 *   - Objetos de prueba en R2 siempre bajo `temp-stress/<runId>/` y borrados en `finally`.
 *   - Circuit breakers de RAM/disco (`isMemoryCritical`, `getDiskFreeBytes`) en cada paso.
 */

import { createHash } from "node:crypto";
import { Reader, Writer, ZipReader, ZipWriter } from "@zip-js/zip-js";
import {
    getWorkerProfile,
    getWorkerTempDir,
    getMemorySnapshot,
    isMemoryPressured,
    isMemoryCritical,
    maybeGc,
    getDiskFreeBytes,
    type MemorySnapshot,
} from "@/lib/auto-tune.ts";
import { uploadFileFromPath, fileExists, deleteObject } from "@/lib/r2.ts";

export type StressPresetName = "smoke" | "survival" | "r2_multipart" | "fleet_burst" | "custom";
export type StressScenarioName = "cpu_hash" | "disk_io" | "memory_pressure" | "zip_microbatch" | "r2_multipart";
export type StressVerdict = "pass" | "warning" | "fail";
export type StressRunFinalStatus = "completed" | "warning" | "failed" | "aborted_safety" | "cancelled";

export interface StressTestConfig {
    scenarios: StressScenarioName[];
    durationSec: number;
    targetMemMB: number;
    diskFileMB: number;
    zipEntries: number;
    r2FileMB: number;
    jobCount: number;
    abortOnPressure: boolean;
}

export interface StressRunMetrics {
    profileName: string;
    containerTotalBytes: number;
    durationMs: number;
    peakRssBytes: number;
    peakHeapUsedBytes: number;
    minSysFreeBytes: number;
    minDiskFreeBytes: number | null;
    memoryPressuredEvents: number;
    gcTriggers: number;
    safetyAbortReason: string | null;
    scenarios: Record<string, Record<string, unknown>>;
}

export interface StressRunOutput {
    status: StressRunFinalStatus;
    verdict: StressVerdict;
    recommendations: string[];
    metrics: StressRunMetrics;
    error?: string;
}

export const STRESS_LIMITS = {
    maxDurationSec: 300,
    maxTargetMemMB: 512,
    maxDiskFileMB: 128,
    maxZipEntries: 250,
    maxR2FileMB: 50,
    maxJobCount: 100,
} as const;

export const ALLOWED_STRESS_SCENARIOS: StressScenarioName[] = [
    "cpu_hash",
    "disk_io",
    "memory_pressure",
    "zip_microbatch",
    "r2_multipart",
];

export const STRESS_PRESETS: Record<StressPresetName, { label: string; description: string; config: StressTestConfig }> = {
    smoke: {
        label: "Quick Smoke",
        description: "CPU/SHA-1, disco 16 MB y memoria moderada (~10 s, sin red externa). Seguro en 512 MB.",
        config: {
            scenarios: ["cpu_hash", "disk_io", "memory_pressure"],
            durationSec: 30,
            targetMemMB: 32,
            diskFileMB: 16,
            zipEntries: 20,
            r2FileMB: 0,
            jobCount: 1,
            abortOnPressure: true,
        },
    },
    survival: {
        label: "Low-RAM Survival",
        description: "Simula ZIP real (50 archivos) con micro-lotes, presión RAM y R2 multipart de 6 MB.",
        config: {
            scenarios: ["cpu_hash", "disk_io", "memory_pressure", "zip_microbatch", "r2_multipart"],
            durationSec: 120,
            targetMemMB: 64,
            diskFileMB: 24,
            zipEntries: 50,
            r2FileMB: 6,
            jobCount: 1,
            abortOnPressure: true,
        },
    },
    r2_multipart: {
        label: "R2 Multipart Check",
        description: "Valida PutObject (1 MB) + Multipart Upload (6 MB), verificación y borrado en temp-stress/.",
        config: {
            scenarios: ["r2_multipart"],
            durationSec: 90,
            targetMemMB: 16,
            diskFileMB: 8,
            zipEntries: 0,
            r2FileMB: 6,
            jobCount: 1,
            abortOnPressure: true,
        },
    },
    fleet_burst: {
        label: "Fleet Burst (BullMQ)",
        description: "Encola N jobs sintéticos en la cola aislada worker-stress-test para medir latencia y distribución.",
        config: {
            scenarios: ["cpu_hash", "disk_io"],
            durationSec: 180,
            targetMemMB: 16,
            diskFileMB: 8,
            zipEntries: 10,
            r2FileMB: 0,
            jobCount: 12,
            abortOnPressure: true,
        },
    },
    custom: {
        label: "Custom",
        description: "Configuración personalizada dentro de los límites de seguridad.",
        config: {
            scenarios: ["cpu_hash", "disk_io", "memory_pressure"],
            durationSec: 60,
            targetMemMB: 32,
            diskFileMB: 16,
            zipEntries: 30,
            r2FileMB: 6,
            jobCount: 1,
            abortOnPressure: true,
        },
    },
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

export function sanitizeStressConfig(preset: StressPresetName, raw?: Partial<StressTestConfig>): StressTestConfig {
    const base = (STRESS_PRESETS[preset] ?? STRESS_PRESETS.smoke).config;
    const validScenarios = Array.isArray(raw?.scenarios)
        ? raw.scenarios.filter((s): s is StressScenarioName =>
            typeof s === "string" && (ALLOWED_STRESS_SCENARIOS as string[]).includes(s)
        )
        : base.scenarios;

    return {
        scenarios: validScenarios.length > 0 ? [...new Set(validScenarios)] : [...base.scenarios],
        durationSec: clampInt(raw?.durationSec, base.durationSec, 5, STRESS_LIMITS.maxDurationSec),
        targetMemMB: clampInt(raw?.targetMemMB, base.targetMemMB, 8, STRESS_LIMITS.maxTargetMemMB),
        diskFileMB: clampInt(raw?.diskFileMB, base.diskFileMB, 1, STRESS_LIMITS.maxDiskFileMB),
        zipEntries: clampInt(raw?.zipEntries, base.zipEntries, 0, STRESS_LIMITS.maxZipEntries),
        r2FileMB: clampInt(raw?.r2FileMB, base.r2FileMB, 0, STRESS_LIMITS.maxR2FileMB),
        jobCount: clampInt(raw?.jobCount, base.jobCount, 1, STRESS_LIMITS.maxJobCount),
        abortOnPressure: raw?.abortOnPressure !== undefined ? Boolean(raw.abortOnPressure) : base.abortOnPressure,
    };
}

class StressAbortError extends Error {
    constructor(public readonly reason: "cancelled" | "safety" | "timeout", message: string) {
        super(message);
        this.name = "StressAbortError";
    }
}

class DenoFileWriter extends Writer<void> {
    constructor(private readonly file: Deno.FsFile) {
        super();
    }
    override async writeUint8Array(array: Uint8Array): Promise<void> {
        let offset = 0;
        while (offset < array.byteLength) {
            offset += await this.file.write(array.subarray(offset));
        }
    }
    override async getData(): Promise<void> {
        return;
    }
}

class DenoFileReader extends Reader<Deno.FsFile> {
    constructor(public readonly file: Deno.FsFile, size: number) {
        super(file);
        this.size = size;
    }
    override async readUint8Array(offset: number, length: number): Promise<Uint8Array> {
        await this.file.seek(offset, Deno.SeekMode.Start);
        const buffer = new Uint8Array(length);
        let bytesRead = 0;
        while (bytesRead < length) {
            const n = await this.file.read(buffer.subarray(bytesRead));
            if (n === null) break;
            bytesRead += n;
        }
        return buffer.subarray(0, bytesRead);
    }
}

async function fillFileDeterministic(filePath: string, sizeBytes: number): Promise<string> {
    const hash = createHash("sha1");
    const chunkSize = 256 * 1024;
    const chunk = new Uint8Array(chunkSize);
    for (let i = 0; i < chunkSize; i++) chunk[i] = (i * 31 + 17) & 0xff;

    const file = await Deno.open(filePath, { write: true, create: true, truncate: true });
    let remaining = sizeBytes;
    try {
        while (remaining > 0) {
            const slice = remaining >= chunkSize ? chunk : chunk.subarray(0, remaining);
            hash.update(slice);
            let offset = 0;
            while (offset < slice.byteLength) {
                offset += await file.write(slice.subarray(offset));
            }
            remaining -= slice.byteLength;
        }
    } finally {
        try { file.close(); } catch { /* ignore */ }
    }
    return hash.digest("hex");
}

function evaluateVerdict(
    metrics: StressRunMetrics,
    status: StressRunFinalStatus,
    containerBytes: number,
): { verdict: StressVerdict; recommendations: string[] } {
    const recommendations: string[] = [];
    const MB = 1024 * 1024;

    if (status === "failed" || status === "aborted_safety") {
        recommendations.push(
            status === "aborted_safety"
                ? `Circuit breaker activado: ${metrics.safetyAbortReason}. Mantén profile=survival y añade swap.`
                : "La prueba falló antes de completar todos los escenarios. Revisa el detalle del error y conectividad a R2/disco.",
        );
        return { verdict: "fail", recommendations };
    }

    if (status === "cancelled") {
        recommendations.push("Prueba cancelada manualmente por el administrador.");
        return { verdict: "warning", recommendations };
    }

    let warning = false;
    const rssRatio = containerBytes > 0 ? metrics.peakRssBytes / containerBytes : 0;

    if (metrics.memoryPressuredEvents > 0) {
        warning = true;
        recommendations.push(
            `Se detectaron ${metrics.memoryPressuredEvents} eventos de presión de RAM. Recomendado: mantener profile=survival o small y verificar swap.`,
        );
    }
    if (rssRatio > 0.8) {
        warning = true;
        recommendations.push(
            `El RSS pico alcanzó ${Math.round(rssRatio * 100)}% del límite del contenedor (${Math.round(metrics.peakRssBytes / MB)} MB / ${Math.round(containerBytes / MB)} MB).`,
        );
    }
    if (metrics.minDiskFreeBytes !== null && metrics.minDiskFreeBytes < 512 * MB) {
        warning = true;
        recommendations.push(
            `Espacio libre bajo en disco temporal (${Math.round(metrics.minDiskFreeBytes / MB)} MB). Considera mover TMPDIR a un volumen mayor.`,
        );
    }

    const r2 = metrics.scenarios["r2_multipart"] as { ok?: boolean; multipartMBps?: number } | undefined;
    if (r2 && r2.ok === false) {
        return {
            verdict: "fail",
            recommendations: [...recommendations, "Falló la prueba de subida multipart a R2."],
        };
    }

    if (recommendations.length === 0) {
        const mbTotal = Math.round(containerBytes / MB);
        const suggested = mbTotal < 700 ? "survival" : mbTotal < 1300 ? "small" : "standard";
        recommendations.push(
            `Hardware y pipeline estables bajo estrés. Perfil recomendado: ${suggested}.`,
        );
    }

    return { verdict: warning ? "warning" : "pass", recommendations };
}

export async function runStressTest(options: {
    runId: string;
    config: StressTestConfig;
    signal?: AbortSignal;
    onProgress?: (progress: number, step: string, partial: StressRunMetrics) => void | Promise<void>;
    /** Override opcional para unit tests (simular presión crítica de RAM) */
    memorySnapshotFn?: () => MemorySnapshot;
}): Promise<StressRunOutput> {
    const start = Date.now();
    const profile = getWorkerProfile();
    const tmpDir = getWorkerTempDir();
    const config = sanitizeStressConfig("custom", options.config);
    const deadlineMs = start + config.durationSec * 1000;
    const getSnap = options.memorySnapshotFn ?? getMemorySnapshot;

    const metrics: StressRunMetrics = {
        profileName: profile.name,
        containerTotalBytes: profile.containerTotalBytes,
        durationMs: 0,
        peakRssBytes: 0,
        peakHeapUsedBytes: 0,
        minSysFreeBytes: Number.MAX_SAFE_INTEGER,
        minDiskFreeBytes: getDiskFreeBytes(tmpDir),
        memoryPressuredEvents: 0,
        gcTriggers: 0,
        safetyAbortReason: null,
        scenarios: {},
    };

    const tempFiles = new Set<string>();
    const r2Keys = new Set<string>();

    const trackTemp = (p: string) => { tempFiles.add(p); return p; };
    const removeTemp = async (p: string) => {
        tempFiles.delete(p);
        try { await Deno.remove(p); } catch { /* best effort */ }
    };

    const sampleGuards = (step: string) => {
        if (options.signal?.aborted) {
            throw new StressAbortError("cancelled", "Cancelled by operator");
        }
        if (Date.now() > deadlineMs) {
            throw new StressAbortError("timeout", `Exceeded max duration (${config.durationSec}s) at step ${step}`);
        }
        const snap = getSnap();
        if (snap.rss > metrics.peakRssBytes) metrics.peakRssBytes = snap.rss;
        if (snap.heapUsed > metrics.peakHeapUsedBytes) metrics.peakHeapUsedBytes = snap.heapUsed;
        if (snap.sysFree > 0 && snap.sysFree < metrics.minSysFreeBytes) metrics.minSysFreeBytes = snap.sysFree;

        const disk = getDiskFreeBytes(tmpDir);
        if (disk !== null) {
            if (metrics.minDiskFreeBytes === null || disk < metrics.minDiskFreeBytes) {
                metrics.minDiskFreeBytes = disk;
            }
            if (disk < 128 * 1024 * 1024) {
                throw new StressAbortError("safety", `LOW_DISK (${Math.round(disk / 1024 / 1024)} MB free) during ${step}`);
            }
        }

        if (isMemoryPressured(profile, snap)) {
            metrics.memoryPressuredEvents++;
            maybeGc();
            metrics.gcTriggers++;
        }
        if (config.abortOnPressure && isMemoryCritical(profile, snap)) {
            throw new StressAbortError(
                "safety",
                `LOW_MEMORY (free=${Math.round(snap.sysFree / 1024 / 1024)} MB, heap=${Math.round(snap.heapUsed / 1024 / 1024)}/${Math.round(snap.heapTotal / 1024 / 1024)} MB) during ${step}`,
            );
        }
    };

    const totalSteps = Math.max(1, config.scenarios.length);
    let completedSteps = 0;

    const report = async (step: string, pctOverride?: number) => {
        metrics.durationMs = Date.now() - start;
        const pct = pctOverride ?? Math.round((completedSteps / totalSteps) * 100);
        await options.onProgress?.(Math.min(100, pct), step, {
            ...metrics,
            minSysFreeBytes: metrics.minSysFreeBytes === Number.MAX_SAFE_INTEGER ? 0 : metrics.minSysFreeBytes,
            scenarios: { ...metrics.scenarios },
        });
    };

    let finalStatus: StressRunFinalStatus = "completed";
    let errorMessage: string | undefined;

    try {
        for (const scenario of config.scenarios) {
            sampleGuards(scenario);
            await report(scenario, Math.round((completedSteps / totalSteps) * 100));

            if (scenario === "cpu_hash") {
                const sStart = Date.now();
                const totalBytes = 16 * 1024 * 1024;
                const block = new Uint8Array(256 * 1024);
                for (let i = 0; i < block.length; i++) block[i] = (i * 13 + 7) & 0xff;
                const hash = createHash("sha1");
                let processed = 0;
                while (processed < totalBytes) {
                    sampleGuards("cpu_hash");
                    hash.update(block);
                    processed += block.length;
                }
                const digest = hash.digest("hex");
                const elapsedMs = Math.max(1, Date.now() - sStart);
                metrics.scenarios["cpu_hash"] = {
                    bytesHashed: totalBytes,
                    elapsedMs,
                    throughputMBps: Number(((totalBytes / (1024 * 1024)) / (elapsedMs / 1000)).toFixed(1)),
                    sha1Sample: digest.slice(0, 12),
                };
            } else if (scenario === "disk_io") {
                const sizeBytes = config.diskFileMB * 1024 * 1024;
                const path = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "stress_", suffix: ".bin" }));

                const wStart = Date.now();
                const expectedHash = await fillFileDeterministic(path, sizeBytes);
                const writeMs = Math.max(1, Date.now() - wStart);
                sampleGuards("disk_io");

                const rStart = Date.now();
                const readFile = await Deno.open(path, { read: true });
                const hash = createHash("sha1");
                const buf = new Uint8Array(256 * 1024);
                try {
                    while (true) {
                        const n = await readFile.read(buf);
                        if (n === null) break;
                        hash.update(buf.subarray(0, n));
                    }
                } finally {
                    try { readFile.close(); } catch { /* ignore */ }
                }
                const readHash = hash.digest("hex");
                const readMs = Math.max(1, Date.now() - rStart);
                await removeTemp(path);

                if (readHash !== expectedHash) {
                    throw new Error("disk_io integrity mismatch between write and read SHA-1");
                }
                metrics.scenarios["disk_io"] = {
                    sizeMB: config.diskFileMB,
                    writeMs,
                    readMs,
                    writeMBps: Number((config.diskFileMB / (writeMs / 1000)).toFixed(1)),
                    readMBps: Number((config.diskFileMB / (readMs / 1000)).toFixed(1)),
                    integrityOk: true,
                };
            } else if (scenario === "memory_pressure") {
                const sStart = Date.now();
                // Nunca asignar más del 60% del límite del contenedor
                const maxSafeMB = Math.max(8, Math.floor((profile.containerTotalBytes / (1024 * 1024)) * 0.6));
                const effectiveTargetMB = Math.min(config.targetMemMB, maxSafeMB);
                const stepMB = 8;
                const blocks: Uint8Array[] = [];
                let allocatedMB = 0;

                try {
                    while (allocatedMB < effectiveTargetMB) {
                        sampleGuards("memory_pressure");
                        const allocSize = Math.min(stepMB, effectiveTargetMB - allocatedMB) * 1024 * 1024;
                        const buf = new Uint8Array(allocSize);
                        // Tocar páginas para que el kernel asigne RAM real
                        for (let i = 0; i < buf.length; i += 4096) buf[i] = 1;
                        blocks.push(buf);
                        allocatedMB += allocSize / (1024 * 1024);
                        sampleGuards("memory_pressure");
                    }
                } finally {
                    blocks.length = 0;
                    maybeGc();
                    metrics.gcTriggers++;
                }

                metrics.scenarios["memory_pressure"] = {
                    requestedMB: config.targetMemMB,
                    allocatedMB,
                    maxSafeMB,
                    elapsedMs: Math.max(1, Date.now() - sStart),
                };
            } else if (scenario === "zip_microbatch") {
                const entryCount = Math.max(1, config.zipEntries || 20);
                const entryBytes = 64 * 1024;
                const zipPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "stress_", suffix: ".zip" }));
                const sStart = Date.now();

                // 1. Generar ZIP sintético en disco
                const zipOut = await Deno.open(zipPath, { write: true, create: true, truncate: true });
                const zipWriter = new ZipWriter(new DenoFileWriter(zipOut));
                for (let i = 0; i < entryCount; i++) {
                    sampleGuards("zip_microbatch");
                    const payload = new Uint8Array(entryBytes);
                    payload.fill((i + 1) & 0xff);
                    await zipWriter.add(`mods/stress-${i}.jar`, new Blob([payload]).stream());
                }
                await zipWriter.close();
                try { zipOut.close(); } catch { /* ignore */ }

                // 2. Extraer + SHA-1 en micro-lotes y borrar cada lote de inmediato
                const zipIn = await Deno.open(zipPath, { read: true });
                const stat = await zipIn.stat();
                const zipReader = new ZipReader(new DenoFileReader(zipIn, stat.size));
                const entries = await zipReader.getEntries();
                const microBatch = Math.max(1, profile.microBatchSize);
                const pending: string[] = [];
                let totalExtractedBytes = 0;

                try {
                    for (const entry of entries) {
                        if (entry.directory) continue;
                        sampleGuards("zip_microbatch");
                        const outPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "stress_", suffix: ".dat" }));
                        const outFile = await Deno.open(outPath, { write: true, create: true, truncate: true });
                        const writer = new DenoFileWriter(outFile);
                        const hash = createHash("sha1");
                        const origWrite = writer.writeUint8Array.bind(writer);
                        writer.writeUint8Array = async (arr: Uint8Array) => {
                            hash.update(arr);
                            await origWrite(arr);
                        };
                        try {
                            await entry.getData(writer);
                        } finally {
                            try { outFile.close(); } catch { /* ignore */ }
                        }
                        hash.digest("hex");
                        const st = await Deno.stat(outPath);
                        totalExtractedBytes += st.size;
                        pending.push(outPath);

                        if (pending.length >= microBatch) {
                            while (pending.length > 0) await removeTemp(pending.pop()!);
                        }
                    }
                    while (pending.length > 0) await removeTemp(pending.pop()!);
                } finally {
                    await zipReader.close().catch(() => {});
                    try { zipIn.close(); } catch { /* ignore */ }
                    await removeTemp(zipPath);
                }

                const elapsedMs = Math.max(1, Date.now() - sStart);
                metrics.scenarios["zip_microbatch"] = {
                    entries: entryCount,
                    microBatchSize: microBatch,
                    extractedMB: Number((totalExtractedBytes / (1024 * 1024)).toFixed(2)),
                    elapsedMs,
                    filesPerSec: Number((entryCount / (elapsedMs / 1000)).toFixed(1)),
                };
            } else if (scenario === "r2_multipart") {
                const largeMB = Math.max(6, config.r2FileMB || 6);
                const smallPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "stress_", suffix: ".bin" }));
                const largePath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "stress_", suffix: ".bin" }));
                const smallKey = `temp-stress/${options.runId}/small-1mb.bin`;
                const largeKey = `temp-stress/${options.runId}/multipart-${largeMB}mb.bin`;
                r2Keys.add(smallKey);
                r2Keys.add(largeKey);

                await fillFileDeterministic(smallPath, 1 * 1024 * 1024);
                await fillFileDeterministic(largePath, largeMB * 1024 * 1024);

                const sStart = Date.now();
                await uploadFileFromPath(smallKey, smallPath, "application/octet-stream");
                const smallMs = Math.max(1, Date.now() - sStart);
                sampleGuards("r2_multipart");

                const mStart = Date.now();
                await uploadFileFromPath(largeKey, largePath, "application/octet-stream");
                const multipartMs = Math.max(1, Date.now() - mStart);

                const exists = await fileExists(largeKey);
                if (!exists) {
                    throw new Error(`Uploaded R2 stress object not found via HEAD: ${largeKey}`);
                }

                await deleteObject(smallKey);
                r2Keys.delete(smallKey);
                await deleteObject(largeKey);
                r2Keys.delete(largeKey);
                await removeTemp(smallPath);
                await removeTemp(largePath);

                metrics.scenarios["r2_multipart"] = {
                    ok: true,
                    smallMB: 1,
                    smallMs,
                    multipartMB: largeMB,
                    multipartMs,
                    multipartMBps: Number((largeMB / (multipartMs / 1000)).toFixed(2)),
                    headVerified: true,
                };
            }

            completedSteps++;
            await report(scenario, Math.round((completedSteps / totalSteps) * 100));
        }
    } catch (err) {
        if (err instanceof StressAbortError) {
            metrics.safetyAbortReason = err.message;
            finalStatus = err.reason === "cancelled" ? "cancelled" : "aborted_safety";
            errorMessage = err.message;
        } else {
            finalStatus = "failed";
            errorMessage = err instanceof Error ? err.message : String(err);
        }
    } finally {
        for (const p of [...tempFiles]) {
            await removeTemp(p);
        }
        for (const key of [...r2Keys]) {
            try { await deleteObject(key); } catch { /* best effort */ }
            r2Keys.delete(key);
        }
    }

    metrics.durationMs = Date.now() - start;
    if (metrics.minSysFreeBytes === Number.MAX_SAFE_INTEGER) {
        metrics.minSysFreeBytes = 0;
    }

    const { verdict, recommendations } = evaluateVerdict(metrics, finalStatus, profile.containerTotalBytes);
    if (finalStatus === "completed" && verdict === "warning") {
        finalStatus = "warning";
    } else if (finalStatus === "completed" && verdict === "fail") {
        finalStatus = "failed";
    }

    return {
        status: finalStatus,
        verdict,
        recommendations,
        metrics,
        error: errorMessage,
    };
}
