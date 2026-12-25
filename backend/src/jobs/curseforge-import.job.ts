import type { Job } from "bullmq";
import { createHash } from "node:crypto";
import { Reader, Writer, ZipReader } from "@zip-js/zip-js";
import type { FileEntry } from "@zip-js/zip-js";
import { db } from "@/db/client.ts";
import {
    modpackFilesTable,
    modpackVersionFilesTable,
    modpackVersionProcessingJobsTable,
    ProcessingJobStatus,
} from "@/db/schema.ts";
import { inArray, eq } from "drizzle-orm";
import { log } from "@/lib/logger.ts";
import { downloadObjectToFile, deleteObject, getFileKey, batchUploadFromPaths } from "@/lib/r2.ts";
import { getFileAndDownloadUrl, downloadFileWithHash } from "@/lib/curseforge.ts";
import {
    getWorkerProfile,
    getWorkerTempDir,
    isMemoryPressured,
    isMemoryCritical,
    maybeGc,
    getDiskFreeBytes,
    getMemorySnapshot,
} from "@/lib/auto-tune.ts";
import type { CurseForgeManifest } from "@/types/curseforge.ts";

// --- Helpers (same as process-modpack-file.job.ts) ---
class DenoFileReader extends Reader<Deno.FsFile> {
    file: Deno.FsFile;
    constructor(file: Deno.FsFile, size: number) {
        super(file);
        this.file = file;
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

class DenoFileWriter extends Writer<void> {
    constructor(private readonly file: Deno.FsFile) {
        super();
    }
    override async writeUint8Array(array: Uint8Array): Promise<void> {
        await this.file.write(array);
    }
    override async getData(): Promise<void> {
        return;
    }
}

async function updateProcessingJob(jobId: string, updates: Partial<{
    status: ProcessingJobStatus;
    progress: number;
    error: string | null;
}>) {
    try {
        const dbUpdates: Record<string, unknown> = { updatedAt: new Date() };
        if (updates.status !== undefined) dbUpdates.status = updates.status;
        if (updates.progress !== undefined) dbUpdates.progress = String(updates.progress);
        if (updates.error !== undefined) dbUpdates.error = updates.error;
        await db.update(modpackVersionProcessingJobsTable)
            .set(dbUpdates as any)
            .where(eq(modpackVersionProcessingJobsTable.jobId, jobId));
    } catch (err) {
        log(`  [WARN] Failed to update processing job: ${err}`);
    }
}

type FileType = "mods" | "resourcepacks" | "config" | "shaderpacks" | "datapacks" | "extras";
type FileSide = "client" | "server" | "both";

function determineSide(filePath: string): FileSide {
    const first = filePath.split("/")[0]?.toLowerCase();
    switch (first) {
        case "mods": case "clientmods": case "config": return "both";
        case "resourcepacks": case "shaderpacks": return "client";
        case "datapacks": case "serverdatapacks": return "server";
        default: return "both";
    }
}

function determineOverrideCategory(relativePath: string): FileType {
    const lower = relativePath.toLowerCase();
    if (lower.startsWith("config/")) return "config";
    if (lower.startsWith("resourcepacks/")) return "resourcepacks";
    if (lower.startsWith("shaderpacks/")) return "shaderpacks";
    if (lower.startsWith("datapacks/")) return "datapacks";
    return "extras";
}

interface FileMeta {
    hash: string;
    path: string;
    fileType: FileType;
    side: FileSide;
    size: number;
}

export const QUEUE_NAME = "curseforge-import";

/** Chunked `inArray` select: evita queries gigantes y picos de memoria. */
async function fetchExistingHashes(allHashes: string[], chunkSize: number): Promise<Set<string>> {
    const existing = new Set<string>();
    for (let i = 0; i < allHashes.length; i += chunkSize) {
        const chunk = allHashes.slice(i, i + chunkSize);
        if (chunk.length === 0) continue;
        const rows = await db.select({ hash: modpackFilesTable.hash })
            .from(modpackFilesTable)
            .where(inArray(modpackFilesTable.hash, chunk));
        for (const r of rows) existing.add(r.hash);
    }
    return existing;
}

export async function curseforgeImportJob(job: Job) {
    const { versionId, modpackId, zipR2Key, manifest } = job.data as {
        versionId: string;
        modpackId: string;
        zipR2Key: string;
        manifest: CurseForgeManifest;
    };

    const jobId = job.id!;
    const start = Date.now();
    const profile = getWorkerProfile();

    // Registro centralizado de temporales: el `finally` los borra TODOS
    // también en error (antes solo se limpiaban en éxito y el disco se llenaba).
    const tempPaths = new Set<string>();
    const trackTemp = (p: string) => { tempPaths.add(p); return p; };
    const untrackTemp = async (p: string) => {
        tempPaths.delete(p);
        try { await Deno.remove(p); } catch { /* best effort */ }
    };

    let tempZipPath: string | null = null;
    let zipFileHandle: Deno.FsFile | null = null;
    let degradedCount = 0;

    try {
        await updateProcessingJob(jobId, { status: ProcessingJobStatus.PROCESSING, progress: 0 });
        log(`═══ curseforge-import [${jobId}] ═══`);
        log(`  Profile: ${profile.name} (dl=${profile.downloadConcurrency} up=${profile.uploadConcurrency} chunk=${profile.insertChunkSize})`);
        log(`  ModpackId: ${modpackId}`);
        log(`  VersionId: ${versionId}`);
        log(`  Mods: ${manifest.files.length}`);

        // ── Step 0: Pre-chequeo de disco (micro-lotes reducen drásticamente el pico) ──
        const tmpDir = getWorkerTempDir();
        const microBatchSize = Math.max(1, profile.microBatchSize);
        const diskFree = getDiskFreeBytes(tmpDir);
        const minFreeBytes = 256 * 1024 * 1024;
        if (manifest.files.length > 0 && diskFree !== null && diskFree < minFreeBytes) {
            throw new Error(
                `LOW_DISK: only ${(diskFree / 1024 / 1024).toFixed(0)}MB free in ${tmpDir}, need ~256MB minimum. Aborting cleanly.`,
            );
        }

        // Helper para subir y borrar cada micro-lote inmediatamente
        const knownHashes = new Set<string>();
        let uploadedTotal = 0;
        let reusedTotal = 0;
        let lastHeartbeatAt = Date.now();

        const flushBatch = async (
            tempFiles: Map<string, { meta: FileMeta; tempPath: string }>,
            versionMetas: FileMeta[],
        ) => {
            if (tempFiles.size === 0 && versionMetas.length === 0) return;

            const hashes = Array.from(tempFiles.keys());
            const existingHashes = await fetchExistingHashes(hashes, profile.insertChunkSize);

            const uploadList: Array<{ key: string; filePath: string; contentType?: string }> = [];
            for (const [hash, item] of tempFiles) {
                if (!existingHashes.has(hash)) {
                    uploadList.push({
                        key: getFileKey(hash),
                        filePath: item.tempPath,
                        contentType: "application/octet-stream",
                    });
                } else {
                    reusedTotal++;
                }
            }

            if (uploadList.length > 0) {
                const uploadResult = await batchUploadFromPaths(uploadList, profile.uploadConcurrency);
                uploadedTotal += uploadResult.uploaded;
                if (uploadResult.skipped > 0) {
                    throw new Error(`${uploadResult.skipped} of ${uploadList.length} files failed to upload to R2`);
                }
            }

            for (const item of tempFiles.values()) {
                await untrackTemp(item.tempPath);
            }

            const fileRows = Array.from(tempFiles.values()).map(({ meta }) => ({
                hash: meta.hash,
                size: String(meta.size),
                mimeType: "application/octet-stream" as string | null,
            }));
            const versionFileRows = versionMetas.map((m) => ({
                fileHash: m.hash,
                modpackVersionId: versionId,
                path: m.path,
                fileType: m.fileType,
                side: m.side,
            }));

            const chunk = profile.insertChunkSize;
            for (let i = 0; i < fileRows.length; i += chunk) {
                await db.insert(modpackFilesTable).values(fileRows.slice(i, i + chunk)).onConflictDoNothing();
            }
            for (let i = 0; i < versionFileRows.length; i += chunk) {
                await db.insert(modpackVersionFilesTable).values(versionFileRows.slice(i, i + chunk)).onConflictDoNothing();
            }

            for (const h of hashes) knownHashes.add(h);
            tempFiles.clear();
            versionMetas.length = 0;
        };

        // ── Step 1: Download ZIP from R2 to disk ──
        tempZipPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "cf-import_", suffix: ".zip" }));
        log(`  Downloading ZIP from R2 to ${tempZipPath}...`);

        await downloadObjectToFile(zipR2Key, tempZipPath);
        const zipStat = await Deno.stat(tempZipPath);
        log(`  Downloaded ${(zipStat.size / 1024 / 1024).toFixed(2)} MB`);

        await updateProcessingJob(jobId, { progress: 10 });

        // ── Step 2: Open ZIP and extract override files ──
        zipFileHandle = await Deno.open(tempZipPath, { read: true });
        const zipReader = new ZipReader(new DenoFileReader(zipFileHandle, zipStat.size));
        const entries = await zipReader.getEntries();

        const overrideFolder = manifest.overrides || "overrides";
        const overrideEntries = entries.filter(
            (e): e is FileEntry =>
                !e.directory && e.filename.startsWith(`${overrideFolder}/`) && !e.filename.startsWith("__MACOSX/"),
        );

        log(`  ZIP entries: ${entries.length}, overrides: ${overrideEntries.length}`);

        // Extract overrides in micro-batches (upload + delete immediately)
        const pendingOverrides = new Map<string, { meta: FileMeta; tempPath: string }>();
        const pendingOverrideMetas: FileMeta[] = [];
        const overrideSeenPaths = new Set<string>();
        let overrideCount = 0;

        for (const entry of overrideEntries) {
            if (isMemoryCritical(profile)) {
                throw new Error("LOW_MEMORY: critical pressure while extracting overrides. Aborting cleanly for retry.");
            }
            const relativePath = entry.filename.substring(overrideFolder.length + 1);
            const category = determineOverrideCategory(relativePath);
            const adjustedPath = category === "extras" ? relativePath : `${category}/${relativePath.substring(relativePath.indexOf("/") + 1)}`;

            if (overrideSeenPaths.has(adjustedPath)) continue;

            const tempPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "ovr_", suffix: ".dat" }));
            const entryFile = await Deno.open(tempPath, { write: true, create: true, read: true });
            const writer = new DenoFileWriter(entryFile);

            const hash = createHash("sha1");
            const origWrite = writer.writeUint8Array.bind(writer);
            writer.writeUint8Array = async (arr: Uint8Array) => {
                hash.update(arr);
                await origWrite(arr);
            };

            try {
                await entry.getData(writer);
            } finally {
                try { entryFile.close(); } catch { /* pipeTo closed it */ }
            }

            const sha1 = hash.digest("hex");
            const stat = await Deno.stat(tempPath);
            if (stat.size === 0) {
                await untrackTemp(tempPath);
                continue;
            }

            overrideSeenPaths.add(adjustedPath);
            overrideCount++;
            const meta: FileMeta = {
                hash: sha1,
                path: adjustedPath,
                fileType: category,
                side: determineSide(adjustedPath),
                size: stat.size,
            };
            pendingOverrideMetas.push(meta);

            if (!knownHashes.has(sha1) && !pendingOverrides.has(sha1)) {
                pendingOverrides.set(sha1, { meta, tempPath });
            } else {
                await untrackTemp(tempPath);
            }

            if (pendingOverrides.size >= microBatchSize || pendingOverrideMetas.length >= microBatchSize * 2) {
                await flushBatch(pendingOverrides, pendingOverrideMetas);
                if (Date.now() - lastHeartbeatAt > 20_000) {
                    await updateProcessingJob(jobId, { progress: 15 });
                    lastHeartbeatAt = Date.now();
                }
            }
        }

        await flushBatch(pendingOverrides, pendingOverrideMetas);
        await zipReader.close();
        try { zipFileHandle.close(); zipFileHandle = null; } catch { }
        // Liberar el ZIP inmediatamente después de extraer overrides (antes de bajar mods)
        if (tempZipPath) {
            await untrackTemp(tempZipPath);
            tempZipPath = null;
        }

        await updateProcessingJob(jobId, { progress: 20 });

        // ── Step 3: Download mods from CurseForge API (micro-lotes streaming) ──
        log(`  Downloading ${manifest.files.length} mods from CurseForge (microBatch=${microBatchSize})...`);
        const pendingMods = new Map<string, { meta: FileMeta; tempPath: string }>();
        const pendingModMetas: FileMeta[] = [];
        let downloaded = 0;
        let failed = 0;

        // Concurrencia auto-ajustada al perfil (1 en survival/free tier).
        const batchSize = Math.max(1, profile.downloadConcurrency);
        for (let i = 0; i < manifest.files.length; i += batchSize) {
            const snap = getMemorySnapshot();
            if (isMemoryCritical(profile, snap)) {
                throw new Error(
                    `LOW_MEMORY: critical pressure at mod ${i}/${manifest.files.length} ` +
                    `(free=${(snap.sysFree / 1024 / 1024).toFixed(0)}MB). Aborting cleanly for retry with lower profile.`,
                );
            }
            if (isMemoryPressured(profile, snap)) {
                degradedCount++;
                maybeGc();
                log(`  [MEM] pressured (free=${(snap.sysFree / 1024 / 1024).toFixed(0)}MB) — throttling, batch of 1`);
                await new Promise((r) => setTimeout(r, 2000));
            }
            const effectiveBatch = isMemoryPressured(profile) ? 1 : batchSize;
            const batch = manifest.files.slice(i, i + effectiveBatch);

            const results = await Promise.allSettled(
                batch.map(async (modFile) => {
                    const resolved = await getFileAndDownloadUrl(modFile.projectID, modFile.fileID);
                    if (!resolved) {
                        log(`  [SKIP] No file info for ${modFile.projectID}/${modFile.fileID}`);
                        return null;
                    }

                    const tempPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "mod_", suffix: ".dat" }));
                    const dl = await downloadFileWithHash(resolved.downloadUrl, tempPath);
                    if (!dl.ok) {
                        await untrackTemp(tempPath);
                        return null;
                    }

                    const modPath = `mods/${resolved.fileInfo.fileName}`;
                    return {
                        hash: dl.sha1,
                        path: modPath,
                        fileType: "mods" as FileType,
                        side: "both" as FileSide,
                        size: resolved.fileInfo.fileLength || dl.size,
                        tempPath,
                    };
                }),
            );

            for (const r of results) {
                if (r.status === "fulfilled" && r.value) {
                    const item = r.value;
                    const meta: FileMeta = {
                        hash: item.hash,
                        path: item.path,
                        fileType: item.fileType,
                        side: item.side,
                        size: item.size,
                    };
                    pendingModMetas.push(meta);
                    if (!knownHashes.has(item.hash) && !pendingMods.has(item.hash)) {
                        pendingMods.set(item.hash, { meta, tempPath: item.tempPath });
                    } else {
                        await untrackTemp(item.tempPath);
                    }
                    downloaded++;
                } else {
                    failed++;
                }
            }

            if (pendingMods.size >= microBatchSize || pendingModMetas.length >= microBatchSize * 2) {
                await flushBatch(pendingMods, pendingModMetas);
            }

            // Heartbeat regular para evitar que otro worker marque el job como stale en conexiones lentas.
            const batchProgress = Math.min(95, 20 + Math.round((i + batch.length) / Math.max(1, manifest.files.length) * 75));
            if (i % (batchSize * 5) === 0 || Date.now() - lastHeartbeatAt > 25_000) {
                await updateProcessingJob(jobId, { progress: batchProgress });
                lastHeartbeatAt = Date.now();
                log(`  Mods progress: ${downloaded + failed}/${manifest.files.length} (${downloaded} ok, ${failed} failed, ${uploadedTotal} uploaded, ${reusedTotal} reused)`);
            }
        }

        await flushBatch(pendingMods, pendingModMetas);

        // ── Step 4: Cleanup temp ZIP in R2 ──
        try { await deleteObject(zipR2Key); } catch { /* best effort */ }

        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        log(`  ✅ CurseForge import completed in ${elapsed}s`);
        log(`     Mods: ${downloaded} downloaded, ${failed} failed (${uploadedTotal} uploaded, ${reusedTotal} reused)`);
        log(`     Overrides: ${overrideCount} files`);
        if (degradedCount > 0) log(`     Memory throttled ${degradedCount}x (profile=${profile.name})`);

        await updateProcessingJob(jobId, { status: ProcessingJobStatus.COMPLETED, progress: 100 });

    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : "";
        const lowMem = message.includes("LOW_MEMORY") || message.includes("LOW_DISK");
        log(`  [ERROR] Job failed${lowMem ? " (retryable resource guard)" : ""}: ${message}`);
        if (stack) log(`  [STACK] ${stack}`);
        await updateProcessingJob(jobId, { status: ProcessingJobStatus.FAILED, error: `${message}\n${stack}` });
        throw err;
    } finally {
        if (zipFileHandle) {
            try { zipFileHandle.close(); } catch { }
        }
        // Limpieza garantizada: ZIP + TODOS los .dat aunque haya fallado.
        if (tempZipPath) {
            tempPaths.delete(tempZipPath);
            try { await Deno.remove(tempZipPath); } catch { }
            tempZipPath = null;
        }
        for (const p of [...tempPaths]) {
            try { await Deno.remove(p); } catch { }
        }
        tempPaths.clear();
    }
}
