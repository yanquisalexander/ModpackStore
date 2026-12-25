import { log } from "@/lib/logger.ts";
import { getWorkerProfile } from "@/lib/auto-tune.ts";
import { getRuntimeEnv } from "@/worker/runtime-config.ts";

// ============================================================================
// Helpers puros (strings) – NO usan aws-sdk. Importa desde aquí si solo
// necesitas generatePresignedUploadUrl u otras funciones relacionadas con S3.
// ============================================================================

export {
    getTempZipKey,
    getFileKey,
    getPublicUrl,
    getModpackImageKey,
    getModpackImageUrl,
    getModpackImageResizedKey,
    getModpackImageResizedUrl,
    getCreatorImageKey,
    getCreatorImageUrl,
    getCreatorAssetKey,
    getCreatorAssetUrl,
    getUserSkinKey,
    getUserSkinUrl,
    getUserCapeKey,
    getUserCapeUrl,
} from "@/lib/r2-keys.ts";

// Config lazy – lee primero de runtime-config (en memoria) y luego de Deno.env.
function getEnv(): { accountId: string; bucket: string; publicDomain: string } {
    const accountId = getRuntimeEnv("R2_ACCOUNT_ID") ?? "";
    const bucket = getRuntimeEnv("R2_BUCKET") ?? "";
    const publicDomain = getRuntimeEnv("R2_PUBLIC_DOMAIN") ?? "";
    if (!accountId || !bucket) {
        throw new Error("R2 missing in runtime configuration or environment");
    }
    return { accountId, bucket, publicDomain };
}

let _s3Client: any = null;
let _s3Fingerprint: string | null = null;

export function resetR2Client(): void {
    _s3Client = null;
    _s3Fingerprint = null;
}

/**
 * Colector compatible con Deno + FetchHttpHandler:
 * `@aws-sdk/client-s3` usa por defecto el `streamCollector` de Node
 * (espera `stream.pipe()`), que falla con `TypeError: stream.pipe is not a function`
 * sobre respuestas `ReadableStream` de `fetch()` (ej. HeadObject / DeleteObject).
 */
async function webStreamCollector(stream: unknown): Promise<Uint8Array> {
    if (!stream) return new Uint8Array(0);
    if (stream instanceof Uint8Array) return stream;
    if (stream instanceof ReadableStream) {
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
                    chunks.push(bytes);
                    total += bytes.byteLength;
                }
            }
        } finally {
            reader.releaseLock();
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const ch of chunks) {
            out.set(ch, offset);
            offset += ch.byteLength;
        }
        return out;
    }
    if (typeof (stream as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === "function") {
        return new Uint8Array(await (stream as Blob).arrayBuffer());
    }
    if (Symbol.asyncIterator in (stream as object)) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of stream as AsyncIterable<Uint8Array | ArrayBuffer>) {
            const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            chunks.push(bytes);
            total += bytes.byteLength;
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const ch of chunks) {
            out.set(ch, offset);
            offset += ch.byteLength;
        }
        return out;
    }
    return new Uint8Array(0);
}

async function getS3Client() {
    const { accountId, bucket } = getEnv();
    const accessKeyId = getRuntimeEnv("R2_ACCESS_KEY_ID") ?? "";
    const secretAccessKey = getRuntimeEnv("R2_SECRET_ACCESS_KEY") ?? "";
    if (!accessKeyId || !secretAccessKey) {
        throw new Error("R2 credentials missing in runtime configuration or environment");
    }
    const fingerprint = `${accountId}:${bucket}:${accessKeyId.slice(0, 6)}:${secretAccessKey.length}`;
    if (!_s3Client || _s3Fingerprint !== fingerprint) {
        // Lazy imports solo cuando realmente se necesita.
        const { S3Client } = await import("@aws-sdk/client-s3");
        const { FetchHttpHandler: SmithyFetchHttpHandler } = await import("@smithy/fetch-http-handler");
        _s3Client = new S3Client({
            region: "auto",
            endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
            forcePathStyle: true,
            credentials: {
                accessKeyId,
                secretAccessKey,
            },
            requestHandler: new SmithyFetchHttpHandler({}),
            streamCollector: webStreamCollector,
            requestChecksumCalculation: "WHEN_REQUIRED",
            responseChecksumValidation: "WHEN_REQUIRED",
        });
        _s3Fingerprint = fingerprint;
    }
    return _s3Client;
}

export async function generatePresignedUploadUrl(
    key: string,
    expiresIn = 3600,
    contentType?: string,
): Promise<string> {
    const { bucket } = getEnv();
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    const client = await getS3Client();
    const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(contentType ? { ContentType: contentType } : {}),
    });
    return getSignedUrl(client, command, { expiresIn });
}

export async function generatePresignedDownloadUrl(key: string, expiresIn = 3600): Promise<string> {
    const { bucket } = getEnv();
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    const client = await getS3Client();
    const command = new GetObjectCommand({ Bucket: bucket, Key: key });
    return getSignedUrl(client, command, { expiresIn });
}

export async function downloadObject(key: string): Promise<Uint8Array> {
    const { bucket } = getEnv();
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new GetObjectCommand({ Bucket: bucket, Key: key });
    const response = await client.send(command);
    return response.Body!.transformToByteArray();
}

export async function uploadObject(key: string, body: Uint8Array, contentType?: string) {
    const { bucket } = getEnv();
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
    });
    await client.send(command);
}

export async function deleteObject(key: string) {
    const { bucket } = getEnv();
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new DeleteObjectCommand({ Bucket: bucket, Key: key });
    try {
        await client.send(command);
    } catch (err: any) {
        if (err?.name === "InternalError" || err?.message?.includes("stream")) {
            // Artefacto conocido del FetchHttpHandler en Deno al leer la
            // respuesta vacía (204) del DELETE: el borrado suele haberse
            // aplicado en R2. Se verifica para no tragar un fallo real.
            let stillExists: boolean | null = null;
            try {
                stillExists = await fileExists(key);
            } catch { /* best effort */ }
            if (stillExists === false) {
                log(`[R2] deleteObject applied (stream read artifact) for key: ${key}`);
                return;
            }
            log(`[R2] deleteObject stream error for key: ${key} (stillExists=${stillExists} name=${err?.name} msg=${err?.message})`);
            if (stillExists === true) throw err; // fallo real: no se borró
            return;
        }
        throw err;
    }
}

export async function fileExists(key: string): Promise<boolean> {
    const { bucket } = getEnv();
    const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new HeadObjectCommand({ Bucket: bucket, Key: key });
    try {
        await client.send(command);
        return true;
    } catch (err: any) {
        if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) return false;
        throw err;
    }
}

export async function getObjectMeta(key: string): Promise<{ size: number; contentType?: string } | null> {
    const { bucket } = getEnv();
    const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new HeadObjectCommand({ Bucket: bucket, Key: key });
    try {
        const res = await client.send(command);
        const size = Number(res.ContentLength ?? 0);
        if (!Number.isFinite(size)) return null;
        return { size, contentType: res.ContentType };
    } catch (err: any) {
        if (err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404) return null;
        throw err;
    }
}

export async function cleanupTempPrefix(prefix: string, maxAgeMs: number): Promise<number> {
    const { bucket } = getEnv();
    const { ListObjectsV2Command, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const cutoff = new Date(Date.now() - maxAgeMs);
    let deleted = 0;
    let continuationToken: string | undefined;

    do {
        const listCmd = new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
        });
        const listed = await client.send(listCmd);

        for (const obj of listed.Contents ?? []) {
            if (obj.LastModified && obj.LastModified < cutoff) {
                try {
                    const delCmd = new DeleteObjectCommand({ Bucket: bucket, Key: obj.Key! });
                    await client.send(delCmd);
                    deleted++;
                } catch {
                    // Best effort
                }
            }
        }

        continuationToken = listed.NextContinuationToken;
    } while (continuationToken);

    return deleted;
}

export async function cleanupOldTempZips(maxAgeMs: number = 24 * 60 * 60 * 1000): Promise<number> {
    const zips = await cleanupTempPrefix("temp-zips/", maxAgeMs);
    const stress = await cleanupTempPrefix("temp-stress/", Math.min(maxAgeMs, 60 * 60 * 1000));
    return zips + stress;
}

export async function downloadObjectToFile(key: string, destinationPath: string): Promise<void> {
    const { bucket } = getEnv();
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new GetObjectCommand({ Bucket: bucket, Key: key });
    const response = await client.send(command);

    if (!response.Body) throw new Error(`Empty body returned from R2 for key: ${key}`);

    const body = response.Body as unknown as {
        pipeTo?: (dest: WritableStream) => Promise<void>;
        transformToByteArray: () => Promise<Uint8Array>;
    };
    if (body.pipeTo) {
        const destFile = await Deno.open(destinationPath, { write: true, create: true, truncate: true });
        try {
            await body.pipeTo(destFile.writable);
        } finally {
            try { destFile.close(); } catch { /* pipeTo already closed it */ }
        }
    } else {
        const bytes = await body.transformToByteArray();
        const destFile = await Deno.open(destinationPath, { write: true, create: true, truncate: true });
        try {
            await destFile.write(bytes);
        } finally {
            destFile.close();
        }
    }
}

// NOTA: no usar Body como ReadableStream con el S3Client en Deno.
// El signer genera firma con payload chunked (STREAMING-AWS4-...) que R2
// rechaza con "signature does not match" (ver commits 386a15a / 7615ef6).
// Por eso uploadFileFromPath bufferiza. Se mantiene por compatibilidad,
// pero su uso directo contra R2 falla.
export async function uploadStreamObject(key: string, stream: ReadableStream, contentType?: string, _contentLength?: number): Promise<void> {
    const { bucket } = getEnv();
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();
    const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: stream,
        ContentType: contentType,
    });
    await client.send(command);
}

const MULTIPART_PART_BYTES = 5 * 1024 * 1024; // 5 MiB (mínimo S3/R2 por parte no final)

async function readExactChunk(file: Deno.FsFile, buffer: Uint8Array): Promise<number> {
    let filled = 0;
    while (filled < buffer.byteLength) {
        const n = await file.read(buffer.subarray(filled));
        if (n === null) break;
        filled += n;
    }
    return filled;
}

/**
 * Sube un archivo grande a R2 usando Multipart Upload en bloques de 5 MiB.
 * Cada parte se envía como `Uint8Array` (Content-Length exacto y firma SigV4
 * válida en Deno). Evita tanto el error 411 Length Required de `fetch` con
 * `ReadableStream` en R2 como los picos de RAM al bufferizar archivos grandes.
 */
async function multipartUploadFromPath(
    key: string,
    filePath: string,
    contentType?: string,
    partSize = MULTIPART_PART_BYTES,
): Promise<void> {
    const { bucket } = getEnv();
    const {
        CreateMultipartUploadCommand,
        UploadPartCommand,
        CompleteMultipartUploadCommand,
        AbortMultipartUploadCommand,
    } = await import("@aws-sdk/client-s3");
    const client = await getS3Client();

    const created = await client.send(new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType,
    }));
    const uploadId = created.UploadId;
    if (!uploadId) {
        throw new Error(`Failed to initiate multipart upload for key: ${key}`);
    }

    const parts: Array<{ ETag: string; PartNumber: number }> = [];
    const file = await Deno.open(filePath, { read: true });

    try {
        const buffer = new Uint8Array(partSize);
        let partNumber = 1;

        while (true) {
            const bytesRead = await readExactChunk(file, buffer);
            if (bytesRead === 0) break;

            // Copiamos o acotamos la vista exacta; no se lee la siguiente parte
            // hasta que await client.send() termina, así el buffer es seguro.
            const body = bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
            const uploaded = await client.send(new UploadPartCommand({
                Bucket: bucket,
                Key: key,
                UploadId: uploadId,
                PartNumber: partNumber,
                Body: body,
                ContentLength: bytesRead,
            }));

            if (!uploaded.ETag) {
                throw new Error(`Missing ETag for multipart upload part ${partNumber} (${key})`);
            }
            parts.push({ ETag: uploaded.ETag, PartNumber: partNumber });
            partNumber++;
        }

        if (parts.length === 0) {
            throw new Error(`Cannot complete multipart upload for empty file: ${key}`);
        }

        await client.send(new CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts },
        }));
    } catch (err) {
        try {
            await client.send(new AbortMultipartUploadCommand({
                Bucket: bucket,
                Key: key,
                UploadId: uploadId,
            }));
        } catch {
            // best effort para no dejar partes huérfanas en R2
        }
        throw err;
    } finally {
        try { file.close(); } catch { /* ignore */ }
    }
}

// Sube un archivo local a R2 sin usar `ReadableStream` en `fetch()` (Deno lo
// envía con `Transfer-Encoding: chunked` y R2 responde 411 Length Required):
// - Archivos <= threshold (5 MiB en survival/small, 8 MiB en standard): PutObject directo.
// - Archivos mayores: Multipart Upload en chunks de 5 MiB (RAM acotada a ~5 MiB,
//   Content-Length exacto y firma SigV4 correcta en cada parte).
export async function uploadFileFromPath(key: string, filePath: string, contentType?: string): Promise<void> {
    const stat = await Deno.stat(filePath);
    const profile = getWorkerProfile();
    const singlePutMaxBytes = Math.max(MULTIPART_PART_BYTES, profile.bufferedUploadMaxBytes);

    if (stat.size > singlePutMaxBytes) {
        await multipartUploadFromPath(key, filePath, contentType);
        return;
    }

    const body = await Deno.readFile(filePath);
    await uploadObject(key, body, contentType);
}

export async function batchUploadFromPaths(
    uploadList: Array<{ key: string; filePath: string; contentType?: string }>,
    concurrency?: number,
): Promise<{ uploaded: number; skipped: number }> {
    const limit = concurrency ?? getWorkerProfile().uploadConcurrency;
    let uploaded = 0;
    let skipped = 0;

    for (let i = 0; i < uploadList.length; i += limit) {
        const batch = uploadList.slice(i, i + limit);

        await Promise.all(batch.map(async (upload) => {
            try {
                await uploadFileFromPath(upload.key, upload.filePath, upload.contentType);
                uploaded++;
            } catch (err) {
                log(`  [ERROR] Failed to upload ${upload.key}: ${err instanceof Error ? err.message : String(err)}`);
                skipped++;
            }
        }));
    }

    return { uploaded, skipped };
}
