import { fetchJson } from "@/lib/fetchWithAuth";
import { API_ENDPOINT } from "@/consts";

export type WorkerQueueName =
    | "process-modpack-files"
    | "curseforge-import"
    | "backup-operations";

export type WorkerStatus =
    | "online"
    | "idle"
    | "busy"
    | "paused"
    | "draining"
    | "offline"
    | "revoked";

export type WorkerDesiredState = "active" | "paused" | "draining" | "revoked";
export type WorkerProfileOverride = "auto" | "survival" | "small" | "standard";

export interface WorkerCapabilities {
    os?: string;
    arch?: string;
    distro?: string;
    denoVersion?: string;
    hostname?: string;
    ramTotalBytes?: number;
    containerLimitBytes?: number | null;
    swapTotalBytes?: number;
    swapFreeBytes?: number;
    cpuCores?: number;
    tmpDir?: string;
    diskFreeBytes?: number | null;
    autoProfile?: string;
    workerVersion?: string;
    installMode?: string;
}

export interface WorkerTelemetry {
    rss?: number;
    heapTotal?: number;
    heapUsed?: number;
    sysTotal?: number;
    sysFree?: number;
    diskFree?: number | null;
    activeJobId?: string | null;
    activeQueue?: string | null;
    profileName?: string;
    heavyActive?: number;
    heavyMax?: number;
    completedSession?: number;
    failedSession?: number;
    uptimeMs?: number;
}

export interface WorkerRecord {
    id: string;
    name: string;
    hostname: string | null;
    tokenPrefix: string;
    status: WorkerStatus;
    effectiveStatus: WorkerStatus;
    desiredState: WorkerDesiredState;
    assignedQueues: WorkerQueueName[];
    activeQueues: WorkerQueueName[];
    profileOverride: WorkerProfileOverride;
    maxHeavyJobs: number | null;
    downloadConcurrency: number | null;
    uploadConcurrency: number | null;
    configVersion: number;
    credentialsVersion: number;
    lastCredentialsFetchedAt: string | null;
    lastHeartbeatAt: string | null;
    ipAddress: string | null;
    capabilities: WorkerCapabilities | null;
    telemetry: WorkerTelemetry | null;
    revokedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface QueueCountsSummary {
    queue: WorkerQueueName;
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
    paused: number;
}

export interface WorkerEventRecord {
    id: string;
    workerId: string;
    type: string;
    message: string;
    metadata: Record<string, unknown> | null;
    actorUserId: string | null;
    createdAt: string;
}

export interface EnrollmentTokenRecord {
    id: string;
    label: string;
    prefix: string;
    presetQueues: WorkerQueueName[];
    presetProfile: WorkerProfileOverride;
    expiresAt: string;
    maxUses: number;
    useCount: number;
    revokedAt: string | null;
    lastUsedByWorkerId: string | null;
    state: "active" | "expired" | "used" | "revoked";
    createdAt: string;
}

export interface CreatedEnrollmentToken {
    token: string;
    record: EnrollmentTokenRecord;
    controlUrl: string;
    installCommand: string;
    installDockerCommand: string;
}

interface ApiResponse<T> {
    success: boolean;
    data: T;
    error?: string;
}

export class AdminWorkersService {
    private static get baseUrl() {
        return `${API_ENDPOINT}/admin/workers`;
    }

    static async listOverview(): Promise<{
        workers: WorkerRecord[];
        queues: QueueCountsSummary[];
        availableQueues: WorkerQueueName[];
        installerUrl: string;
    }> {
        const res = await fetchJson<ApiResponse<{
            workers: WorkerRecord[];
            queues: QueueCountsSummary[];
            availableQueues: WorkerQueueName[];
            installerUrl: string;
        }>>(this.baseUrl);
        return res.data;
    }

    static async getDetail(id: string): Promise<{ worker: WorkerRecord; events: WorkerEventRecord[] }> {
        const res = await fetchJson<ApiResponse<{ worker: WorkerRecord; events: WorkerEventRecord[] }>>(
            `${this.baseUrl}/${id}`,
        );
        return res.data;
    }

    static async updateWorker(
        id: string,
        patch: Partial<{
            name: string;
            assignedQueues: WorkerQueueName[];
            desiredState: WorkerDesiredState;
            profileOverride: WorkerProfileOverride;
            maxHeavyJobs: number | null;
            downloadConcurrency: number | null;
            uploadConcurrency: number | null;
        }>,
    ): Promise<WorkerRecord> {
        const res = await fetchJson<ApiResponse<WorkerRecord>>(`${this.baseUrl}/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch),
        });
        return res.data;
    }

    static async rotateCredentials(id: string): Promise<WorkerRecord> {
        const res = await fetchJson<ApiResponse<WorkerRecord>>(
            `${this.baseUrl}/${id}/rotate-credentials`,
            { method: "POST" },
        );
        return res.data;
    }

    static async revokeWorker(id: string): Promise<WorkerRecord> {
        const res = await fetchJson<ApiResponse<WorkerRecord>>(
            `${this.baseUrl}/${id}/revoke`,
            { method: "POST" },
        );
        return res.data;
    }

    static async deleteWorker(id: string): Promise<void> {
        await fetchJson<ApiResponse<unknown>>(`${this.baseUrl}/${id}`, {
            method: "DELETE",
        });
    }

    static async listEnrollmentTokens(): Promise<EnrollmentTokenRecord[]> {
        const res = await fetchJson<ApiResponse<EnrollmentTokenRecord[]>>(
            `${this.baseUrl}/enrollment-tokens`,
        );
        return res.data;
    }

    static async createEnrollmentToken(payload: {
        label: string;
        presetQueues: WorkerQueueName[];
        presetProfile: WorkerProfileOverride;
        expiresInMinutes: number;
        maxUses: number;
    }): Promise<CreatedEnrollmentToken> {
        const res = await fetchJson<ApiResponse<CreatedEnrollmentToken>>(
            `${this.baseUrl}/enrollment-tokens`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            },
        );
        return res.data;
    }

    static async revokeEnrollmentToken(id: string): Promise<EnrollmentTokenRecord> {
        const res = await fetchJson<ApiResponse<EnrollmentTokenRecord>>(
            `${this.baseUrl}/enrollment-tokens/${id}`,
            { method: "DELETE" },
        );
        return res.data;
    }
}
