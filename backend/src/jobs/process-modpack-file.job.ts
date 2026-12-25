import type { Job } from "bullmq";
import { createHash } from "node:crypto";
import { Reader, Writer, ZipReader } from "@zip-js/zip-js";
import { db } from "@/db/client.ts";
import {
    modpackVersionsTable,
    modpackFilesTable,
    modpackVersionFilesTable,
    modpackVersionProcessingJobsTable,
    ProcessingJobStatus,
} from "@/db/schema.ts";
import { eq, inArray } from "drizzle-orm";
import { log } from "@/lib/logger.ts";
import { downloadObjectToFile, deleteObject, getTempZipKey, getFileKey, batchUploadFromPaths } from "@/lib/r2.ts";
import {
    getWorkerProfile,
    getWorkerTempDir,
    isMemoryPressured,
    isMemoryCritical,
    maybeGc,
    getDiskFreeBytes,
    getMemorySnapshot,
} from "@/lib/auto-tune.ts";

// --- Helper para que zip.js lea desde el disco en lugar de la RAM ---
class DenoFileReader extends Reader<Deno.FsFile> {
    file: Deno.FsFile;
    constructor(file: Deno.FsFile, size: number) {
        super(file);
        this.file = file;
        this.size = size; // Propiedad requerida por zip.js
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

// --- Writer para que zip.js escriba directamente al archivo temporal ---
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
        log(`  [WARN] Failed to update processing job status: ${err}`);
    }
}

export const QUEUE_NAME = "process-modpack-files";

type FileType = "mods" | "resourcepacks" | "config" | "shaderpacks" | "datapacks" | "extras";
type FileSide = "client" | "server" | "both";

interface FileMeta {
    hash: string;
    path: string;
    fileType: FileType;
    side: FileSide;
    size: number;
}

function determineSideByPath(filePath: string): FileSide {
    const firstDir = filePath.split("/")[0]?.toLowerCase();
    switch (firstDir) {
        case "mods":
        case "clientmods":
        case "config":
            return "both";
        case "resourcepacks":
        case "shaderpacks":
            return "client";
        case "datapacks":
        case "serverdatapacks":
            return "server";
        default:
            return "both";
    }
}

export async function processModpackFiles(job: Job) {
    const { versionId, fileType } = job.data as { versionId: string; fileType: string };
    const start = Date.now();
    const jobId = job.id!;
    const profile = getWorkerProfile();
    const INSERT_CHUNK_SIZE = profile.insertChunkSize;
    const MICRO_BATCH_SIZE = Math.max(1, profile.microBatchSize);
    const tmpDir = getWorkerTempDir();
    let zipKey = "";

    // Registro centralizado de temporales: limpieza garantizada en `finally`.
    const tempPaths = new Set<string>();
    const trackTemp = (p: string) => { tempPaths.add(p); return p; };
    const untrackTemp = async (p: string) => {
        tempPaths.delete(p);
        try { await Deno.remove(p); } catch { /* best effort */ }
    };

    // Almacenará la ruta de nuestro ZIP temporal en disco
    let tempZipPath: string | null = null;
    let zipFile: Deno.FsFile | null = null;

    try {
        await updateProcessingJob(jobId, { status: ProcessingJobStatus.PROCESSING, progress: 0 });

        log(`═══ process-modpack-files [${jobId}] ═══`);
        log(`  Profile: ${profile.name} (up=${profile.uploadConcurrency} chunk=${INSERT_CHUNK_SIZE})`);
        log(`  FileType: ${fileType}`);
        log(`  VersionId: ${versionId}`);

        const [version] = await db.select()
            .from(modpackVersionsTable)
            .where(eq(modpackVersionsTable.id, versionId))
            .limit(1);

        if (!version) {
            log(`  [ERROR] Version ${versionId} not found, aborting`);
            await updateProcessingJob(jobId, { status: ProcessingJobStatus.FAILED, error: "Version not found" });
            return;
        }

        const modpackId = version.modpackId;
        zipKey = getTempZipKey(modpackId, versionId, fileType);

        // 1. Crear archivo temporal en disco para descargar el ZIP
        tempZipPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "modpack_", suffix: ".zip" }));
        log(`  ZIP key: ${zipKey}`);
        log(`  Downloading ZIP directly to disk (${tempZipPath})...`);

        try {
            await downloadObjectToFile(zipKey, tempZipPath);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(`  [ERROR] Failed to download ZIP: ${msg}`);
            await updateProcessingJob(jobId, { status: ProcessingJobStatus.FAILED, error: `Failed to download ZIP: ${msg}` });
            if (msg.includes("NoSuchKey") || msg.includes("does not exist")) return;
            throw err;
        }

        await updateProcessingJob(jobId, { progress: 20 });

        // Abrir el ZIP desde el disco sin cargarlo a RAM
        zipFile = await Deno.open(tempZipPath, { read: true });
        const zipStat = await zipFile.stat();
        log(`  Downloaded ${(zipStat.size / 1024 / 1024).toFixed(2)} MB to disk`);

        // Pre-chequeo de disco: con micro-lotes solo coexisten el ZIP + un puñado de archivos.
        const diskFree = getDiskFreeBytes(tmpDir);
        const minNeeded = Math.max(64 * 1024 * 1024, Math.floor(zipStat.size * 1.5));
        if (diskFree !== null && diskFree < minNeeded) {
            throw new Error(
                `LOW_DISK: only ${(diskFree / 1024 / 1024).toFixed(0)}MB free in ${tmpDir}, need ~${(minNeeded / 1024 / 1024).toFixed(0)}MB. Aborting cleanly.`,
            );
        }

        log(`  Reading ZIP entries...`);
        const zipReader = new ZipReader(new DenoFileReader(zipFile, zipStat.size));
        const entries = await zipReader.getEntries();

        const rootDirs = new Set<string>();
        for (const entry of entries) {
            if (entry.directory) {
                const dir = entry.filename.split("/")[0];
                if (dir) rootDirs.add(dir);
            }
        }
        const stripPrefix = rootDirs.size === 1 && rootDirs.has(fileType) ? `${fileType}/` : "";

        log(`  ${entries.length} entries found, processing in micro-batches of ${MICRO_BATCH_SIZE}...`);

        const knownHashes = new Set<string>(); // hashes ya verificados/subidos en este job
        const pendingFiles = new Map<string, { meta: FileMeta; tempPath: string }>(); // hash -> temp
        const pendingVersionFiles: FileMeta[] = [];
        const extCounts = new Map<string, number>();
        let skipped = 0;
        let uploaded = 0;
        let totalFiles = 0;
        let dedupSavingsLocal = 0;
        let crossJobSkipped = 0;
        let lastHeartbeatAt = Date.now();

        async function flushMicroBatch() {
            if (pendingFiles.size === 0 && pendingVersionFiles.length === 0) return;

            const batchHashes = Array.from(pendingFiles.keys());
            const existingHashes = new Set<string>();
            for (let i = 0; i < batchHashes.length; i += INSERT_CHUNK_SIZE) {
                const chunkHashes = batchHashes.slice(i, i + INSERT_CHUNK_SIZE);
                if (chunkHashes.length === 0) continue;
                const existingFiles = await db.select({ hash: modpackFilesTable.hash })
                    .from(modpackFilesTable)
                    .where(inArray(modpackFilesTable.hash, chunkHashes));
                for (const ef of existingFiles) existingHashes.add(ef.hash);
            }

            const uploadList: Array<{ key: string; filePath: string; contentType?: string }> = [];
            for (const [hash, item] of pendingFiles) {
                if (!existingHashes.has(hash)) {
                    uploadList.push({
                        key: getFileKey(hash),
                        filePath: item.tempPath,
                        contentType: "application/octet-stream",
                    });
                } else {
                    crossJobSkipped++;
                }
            }

            if (uploadList.length > 0) {
                const result = await batchUploadFromPaths(uploadList, profile.uploadConcurrency);
                uploaded += result.uploaded;
                if (result.skipped > 0) {
                    throw new Error(`${result.skipped} of ${uploadList.length} files failed to upload to R2`);
                }
            }

            // Borrar inmediatamente los temporales de este lote antes de extraer el siguiente.
            for (const item of pendingFiles.values()) {
                await untrackTemp(item.tempPath);
            }

            const fileRows = Array.from(pendingFiles.values()).map(({ meta }) => ({
                hash: meta.hash,
                size: String(meta.size),
                mimeType: "application/octet-stream" as string | null,
            }));
            for (let i = 0; i < fileRows.length; i += INSERT_CHUNK_SIZE) {
                await db.insert(modpackFilesTable).values(fileRows.slice(i, i + INSERT_CHUNK_SIZE)).onConflictDoNothing();
            }

            const versionFileRows = pendingVersionFiles.map((pf) => ({
                fileHash: pf.hash,
                modpackVersionId: versionId,
                path: pf.path,
                fileType: pf.fileType,
                side: pf.side,
            }));
            for (let i = 0; i < versionFileRows.length; i += INSERT_CHUNK_SIZE) {
                await db.insert(modpackVersionFilesTable).values(versionFileRows.slice(i, i + INSERT_CHUNK_SIZE)).onConflictDoNothing();
            }

            for (const hash of batchHashes) knownHashes.add(hash);
            pendingFiles.clear();
            pendingVersionFiles.length = 0;
        }

        // 3. Procesar archivo por archivo en micro-lotes (pico mínimo de disco y RAM)
        let processedCount = 0;
        const totalEntries = Math.max(1, entries.length);
        for (const entry of entries) {
            if (entry.directory) continue;
            if (entry.filename.startsWith("__MACOSX/")) { skipped++; continue; }
            if (entry.filename.startsWith(".")) { skipped++; continue; }

            processedCount++;
            if (processedCount <= 3) log(`  [DEBUG] Processing entry #${processedCount}: ${entry.filename} (${entry.compressedSize}→${entry.uncompressedSize} bytes)`);

            // Watermark de memoria cada 25 entradas: degradar o abortar limpio.
            if (processedCount % 25 === 0) {
                const snap = getMemorySnapshot();
                if (isMemoryCritical(profile, snap)) {
                    throw new Error(
                        `LOW_MEMORY: critical pressure at entry ${processedCount}/${entries.length}. Aborting cleanly for retry.`,
                    );
                }
                if (isMemoryPressured(profile, snap)) {
                    maybeGc();
                    await new Promise((r) => setTimeout(r, 1000));
                }
            }

            const tempEntryPath = trackTemp(await Deno.makeTempFile({ dir: tmpDir, prefix: "entry_", suffix: ".dat" }));
            const entryFile = await Deno.open(tempEntryPath, { write: true, read: true, create: true });
            const entryWriter = new DenoFileWriter(entryFile);

            let sha1Hex = "";
            let contentSize = 0;

            try {
                const hash = createHash("sha1");
                const originalWrite = entryWriter.writeUint8Array.bind(entryWriter);
                entryWriter.writeUint8Array = async (array: Uint8Array) => {
                    hash.update(array);
                    await originalWrite(array);
                };

                await entry.getData(entryWriter);
                sha1Hex = hash.digest("hex");
                const entryStat = await entryFile.stat();
                contentSize = entryStat.size;
            } finally {
                try { entryFile.close(); } catch { /* Ignorar si ya fue cerrado */ }
            }

            if (contentSize === 0) {
                skipped++;
                await untrackTemp(tempEntryPath);
                continue;
            }

            const filePath = stripPrefix ? entry.filename.slice(stripPrefix.length) : entry.filename;
            const side = determineSideByPath(filePath);
            const meta: FileMeta = { hash: sha1Hex, path: filePath, fileType: fileType as FileType, side, size: contentSize };

            totalFiles++;
            pendingVersionFiles.push(meta);

            if (!knownHashes.has(sha1Hex) && !pendingFiles.has(sha1Hex)) {
                pendingFiles.set(sha1Hex, { meta, tempPath: tempEntryPath });
            } else {
                dedupSavingsLocal += contentSize;
                await untrackTemp(tempEntryPath);
            }

            const ext = filePath.includes(".") ? filePath.split(".").pop()!.toLowerCase() : "(none)";
            extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);

            if (pendingFiles.size >= MICRO_BATCH_SIZE || pendingVersionFiles.length >= MICRO_BATCH_SIZE * 2) {
                await flushMicroBatch();
                if (Date.now() - lastHeartbeatAt > 15_000 || totalFiles % 50 === 0) {
                    const progress = Math.min(95, 20 + Math.round((processedCount / totalEntries) * 75));
                    await updateProcessingJob(jobId, { progress });
                    lastHeartbeatAt = Date.now();
                    log(`  Progress: ${totalFiles} files processed (${uploaded} uploaded, ${crossJobSkipped} reused)...`);
                }
            }
        }

        await zipReader.close();
        await flushMicroBatch();

        log(`  Summary: ${totalFiles} files (${uploaded} uploaded, ${crossJobSkipped} already in DB, ${skipped} skipped${dedupSavingsLocal > 0 ? `, ${(dedupSavingsLocal / 1024 / 1024).toFixed(2)} MB deduped intra-ZIP` : ""})`);
        log(`  ✅ Completed in ${((Date.now() - start) / 1000).toFixed(1)}s`);
        await updateProcessingJob(jobId, { status: ProcessingJobStatus.COMPLETED, progress: 100 });

        if (zipKey) {
            try {
                await deleteObject(zipKey);
                log(`  Cleaned up temp ZIP in R2: ${zipKey}`);
            } catch { /* Best effort */ }
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : "";
        const lowMem = message.includes("LOW_MEMORY") || message.includes("LOW_DISK");
        log(`  [ERROR] Job failed${lowMem ? " (retryable resource guard)" : ""}: ${message}`);
        if (stack) log(`  [STACK] ${stack}`);
        await updateProcessingJob(jobId, { status: ProcessingJobStatus.FAILED, error: `${message}\n${stack}` });
        throw err;
    } finally {
        // Limpiar recursos físicos del Worker (ZIP + TODOS los .dat aunque haya fallado)
        if (zipFile) {
            try { zipFile.close(); } catch { }
        }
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