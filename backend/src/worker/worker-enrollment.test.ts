import {
    getWorkerProfile,
    downgradeProfile,
    resetAutoTune,
    applyProfileOverride,
    isMemoryPressured,
    isMemoryCritical,
} from "@/lib/auto-tune.ts";
import {
    generatePrefixedToken,
    parsePrefixedToken,
    timingSafeEqual,
    buildScopedCredentialsFromEnv,
    normalizeQueues,
    ENROLL_TOKEN_SCHEME,
    WORKER_TOKEN_SCHEME,
} from "@/services/worker-registry.service.ts";
import {
    setRuntimeConfig,
    getRuntimeEnv,
    clearRuntimeSecrets,
} from "@/worker/runtime-config.ts";

function assert(cond: unknown, msg: string) {
    if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

Deno.test("auto-tune: downgrade and override profiles work cleanly", () => {
    resetAutoTune();
    const standard = applyProfileOverride({ profileOverride: "standard" });
    assert(standard.name === "standard", "expected standard profile");
    assert(standard.microBatchSize === 25, "expected standard microBatchSize=25");
    assert(standard.bufferedUploadMaxBytes === 8 * 1024 * 1024, "expected 8MB buffer cap");

    const small = downgradeProfile(standard);
    assert(small.name === "small", "expected downgrade to small");
    assert(small.forceStreamingUpload === true, "small must force streaming upload");

    const survival = downgradeProfile(small);
    assert(survival.name === "survival", "expected downgrade to survival");
    assert(survival.maxHeavyJobsParallel === 1, "survival must allow 1 heavy job");
    assert(survival.microBatchSize === 5, "survival microBatchSize=5");

    const custom = applyProfileOverride({
        profileOverride: "survival",
        uploadConcurrency: 2,
        downloadConcurrency: 3,
    });
    assert(custom.uploadConcurrency === 2, "custom uploadConcurrency override");
    assert(custom.downloadConcurrency === 3, "custom downloadConcurrency override");

    const MB = 1024 * 1024;
    const heapCeiling = survival.heapMB * MB;
    assert(isMemoryPressured(survival, { heapUsed: heapCeiling * 0.9, heapTotal: heapCeiling, rss: 100 * MB, sysTotal: 512 * MB, sysFree: 200 * MB }), "85%+ heap ceiling must pressure");
    assert(isMemoryCritical(survival, { heapUsed: heapCeiling * 0.96, heapTotal: heapCeiling, rss: 100 * MB, sysTotal: 512 * MB, sysFree: 200 * MB }), "95%+ heap ceiling must be critical");
    assert(!isMemoryCritical(survival, { heapUsed: 84 * MB, heapTotal: 87 * MB, rss: 110 * MB, sysTotal: 512 * MB, sysFree: 300 * MB }), "small committed V8 heapTotal must NOT false-abort");
    resetAutoTune();
    const _ = getWorkerProfile();
    assert(_.microBatchSize >= 1, "resolved profile has positive microBatchSize");
});

Deno.test("worker tokens: generation, prefix parsing, and constant-time equality", async () => {
    const enroll = await generatePrefixedToken(ENROLL_TOKEN_SCHEME);
    const worker = await generatePrefixedToken(WORKER_TOKEN_SCHEME);

    assert(enroll.full.startsWith("mpe_"), "enroll token starts with mpe_");
    assert(worker.full.startsWith("mpw_"), "worker token starts with mpw_");
    assert(parsePrefixedToken(enroll.full, ENROLL_TOKEN_SCHEME) === enroll.prefix, "enroll prefix matches");
    assert(parsePrefixedToken(worker.full, WORKER_TOKEN_SCHEME) === worker.prefix, "worker prefix matches");
    assert(parsePrefixedToken(enroll.full, WORKER_TOKEN_SCHEME) === null, "wrong scheme must fail");
    assert(parsePrefixedToken("mpw_short", WORKER_TOKEN_SCHEME) === null, "malformed token must fail");
    assert(timingSafeEqual(enroll.hash, enroll.hash) === true, "identical hashes match");
    assert(timingSafeEqual(enroll.hash, worker.hash) === false, "different hashes do not match");
});

Deno.test("scoped credentials: only returns secrets needed for assigned queues", () => {
    const fakeEnvMap: Record<string, string> = {
        REDIS_URL: "redis://default:secret@redis:6379",
        WORKER_REDIS_URL: "redis://worker:aclpass@redis:6379",
        DATABASE_URL: "postgresql://user:pass@pg:5432/db",
        R2_ACCOUNT_ID: "acc123",
        R2_BUCKET: "modpacks",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sk",
        CURSEFORGE_API_KEY: "cf-secret",
    };
    const fakeEnv = (k: string) => fakeEnvMap[k];

    const empty = buildScopedCredentialsFromEnv([], 1, fakeEnv);
    assert(!empty.redisUrl && !empty.databaseUrl && !empty.r2 && !empty.curseforgeApiKey, "no queues -> no secrets");

    const filesOnly = buildScopedCredentialsFromEnv(["process-modpack-files"], 2, fakeEnv);
    assert(filesOnly.redisUrl === fakeEnvMap.WORKER_REDIS_URL, "prefers scoped WORKER_REDIS_URL");
    assert(filesOnly.databaseUrl === fakeEnvMap.DATABASE_URL, "files queue gets DB URL");
    assert(Boolean(filesOnly.r2), "files queue gets R2 creds");
    assert(!filesOnly.curseforgeApiKey, "files queue must NOT receive CURSEFORGE_API_KEY");

    const cf = buildScopedCredentialsFromEnv(["curseforge-import"], 3, fakeEnv);
    assert(cf.curseforgeApiKey === "cf-secret", "curseforge queue receives API key");

    const normalized = normalizeQueues(["process-modpack-files", "invalid-queue", "process-modpack-files"]);
    assert(normalized.length === 1 && normalized[0] === "process-modpack-files", "dedups and filters queues");
});

Deno.test("runtime-config: stores secrets in RAM and clears them cleanly", () => {
    setRuntimeConfig({
        workerId: "w-1",
        workerName: "node-1",
        redisUrl: "redis://ram-only",
        curseforgeApiKey: "cf-ram",
        r2: {
            accountId: "a",
            bucket: "b",
            accessKeyId: "k",
            secretAccessKey: "s",
        },
    });
    assert(getRuntimeEnv("REDIS_URL") === "redis://ram-only", "reads runtime redisUrl");
    assert(getRuntimeEnv("CURSEFORGE_API_KEY") === "cf-ram", "reads runtime curseforgeApiKey");
    assert(getRuntimeEnv("R2_BUCKET") === "b", "reads runtime R2 bucket");

    clearRuntimeSecrets();
    assert(getRuntimeEnv("REDIS_URL") === Deno.env.get("REDIS_URL"), "redisUrl cleared from RAM");
    assert(getRuntimeEnv("CURSEFORGE_API_KEY") === Deno.env.get("CURSEFORGE_API_KEY"), "cf key cleared from RAM");
});
