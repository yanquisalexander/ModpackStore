/*
    This is the entrypoint for the worker mode (both legacy --worker-mode
    and standalone worker-entry.ts).
*/

export const initWorker = async (options?: { configPath?: string }) => {
    const { startWorkerRuntime } = await import("./worker.tsx");
    await startWorkerRuntime(options);
};
