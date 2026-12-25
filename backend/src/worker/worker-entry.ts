/**
 * worker-entry.ts — Entrypoint liviano solo-worker.
 *
 * NO importa rutas Hono de la API, ni seeds, ni OAuth.
 * Usado por:
 *   - El binario precompilado (`deno compile`)
 *   - El tarball ligero (`deno task worker`)
 *   - El target `worker` del Dockerfile
 *
 * Flags:
 *   --config <path>   Ruta a worker.json (default: env WORKER_CONFIG_FILE)
 *   --version         Imprime versión del worker y sale
 *   --check           Smoke test local (auto-tune, deps, BullMQ) sin abrir DB/Redis
 */

import { getWorkerProfile, formatProfileLine, detectHostCapabilities } from "@/lib/auto-tune.ts";
import { WORKER_VERSION } from "@/worker/control-client.ts";

function getArgValue(flag: string): string | undefined {
    const idx = Deno.args.indexOf(flag);
    if (idx >= 0 && idx + 1 < Deno.args.length) {
        return Deno.args[idx + 1];
    }
    const prefix = `${flag}=`;
    const match = Deno.args.find((a) => a.startsWith(prefix));
    return match ? match.slice(prefix.length) : undefined;
}

if (Deno.args.includes("--version")) {
    console.log(`modpack-worker ${WORKER_VERSION}`);
    Deno.exit(0);
}

if (Deno.args.includes("--check")) {
    const profile = getWorkerProfile();
    const caps = detectHostCapabilities(WORKER_VERSION);
    // Verificar que módulos pesados críticos resuelven correctamente (incl. en binario compilado)
    await import("bullmq");
    await import("@zip-js/zip-js");
    await import("@/jobs/index.ts");
    console.log(`[CHECK] OK modpack-worker ${WORKER_VERSION}`);
    console.log(`[CHECK] ${formatProfileLine(profile)}`);
    console.log(`[CHECK] os=${caps.os} arch=${caps.arch} distro="${caps.distro}" cpus=${caps.cpuCores} tmpDir=${caps.tmpDir}`);
    Deno.exit(0);
}

if (Deno.args.includes("--stress-test")) {
    const { runStressTest, STRESS_PRESETS } = await import("@/worker/stress-runner.ts");
    const presetArg = getArgValue("--preset") || "smoke";
    const preset = (presetArg in STRESS_PRESETS ? presetArg : "smoke") as keyof typeof STRESS_PRESETS;
    const config = STRESS_PRESETS[preset].config;
    console.log(`[STRESS] Running local preset="${preset}" scenarios=[${config.scenarios.join(", ")}]`);
    const output = await runStressTest({
        runId: `cli-${Date.now()}`,
        config,
        onProgress: (pct, step) => console.log(`[STRESS] ${pct}% — ${step}`),
    });
    console.log(JSON.stringify(output, null, 2));
    Deno.exit(output.verdict === "fail" ? 1 : 0);
}

const configPath = getArgValue("--config");
const { startWorkerRuntime } = await import("./worker.tsx");
await startWorkerRuntime({ configPath });
