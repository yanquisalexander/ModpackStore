#!/bin/sh
set -e

# 1. Autocálculo de RAM recomendada si no se especifica V8_MAX_MEMORY
if [ -z "$V8_MAX_MEMORY" ]; then
    # cgroups v2 (Render / Docker moderno)
    if [ -f /sys/fs/cgroup/memory.max ]; then
        CGROUP_MAX=$(cat /sys/fs/cgroup/memory.max)
        if [ "$CGROUP_MAX" != "max" ] && [ -n "$CGROUP_MAX" ]; then
            CONTAINER_MB=$((CGROUP_MAX / 1024 / 1024))
            if [ "$CONTAINER_MB" -gt 1200 ]; then
                MAX_RAM=$((CONTAINER_MB - 384))
            elif [ "$CONTAINER_MB" -gt 512 ]; then
                MAX_RAM=$((CONTAINER_MB - 256))
            elif [ "$CONTAINER_MB" -gt 256 ]; then
                MAX_RAM=$((CONTAINER_MB - 192))
            else
                MAX_RAM=128
            fi
            echo "[STARTUP] Auto-detected cgroups v2 limit: ${CONTAINER_MB}MB. Setting V8 limit to: ${MAX_RAM}MB"
        fi
    fi

    # Fallback por cgroups v1 si el v2 no existe
    if [ -z "$MAX_RAM" ] && [ -f /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
        CGROUP_MAX=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes)
        if [ "$CGROUP_MAX" -lt 9223372036854771707 ]; then
            CONTAINER_MB=$((CGROUP_MAX / 1024 / 1024))
            if [ "$CONTAINER_MB" -gt 1200 ]; then
                MAX_RAM=$((CONTAINER_MB - 384))
            elif [ "$CONTAINER_MB" -gt 512 ]; then
                MAX_RAM=$((CONTAINER_MB - 256))
            elif [ "$CONTAINER_MB" -gt 256 ]; then
                MAX_RAM=$((CONTAINER_MB - 192))
            else
                MAX_RAM=128
            fi
            echo "[STARTUP] Auto-detected cgroups v1 limit: ${CONTAINER_MB}MB. Setting V8 limit to: ${MAX_RAM}MB"
        fi
    fi

    MAX_RAM=${MAX_RAM:-256}
else
    echo "[STARTUP] Using manual V8_MAX_MEMORY override: ${V8_MAX_MEMORY}MB"
    MAX_RAM=$V8_MAX_MEMORY
fi

# 2. Flags base consolidados
DENO_FLAGS="--allow-net --allow-read --allow-env --allow-write --allow-ffi --allow-sys --allow-run=df --no-prompt"
V8_FLAGS="--v8-flags=--max-old-space-size=${MAX_RAM},--expose-gc"

echo "[STARTUP] Starting Deno process (V8 Max RAM: ${MAX_RAM}MB)..."

if [ "$WORKER_MODE" = "1" ]; then
    echo "[STARTUP] Mode: WORKER"
    if [ -n "$WORKER_CONFIG_FILE" ]; then
        exec deno run $DENO_FLAGS $V8_FLAGS src/worker/worker-entry.ts --config "$WORKER_CONFIG_FILE"
    else
        exec deno run $DENO_FLAGS $V8_FLAGS src/worker/worker-entry.ts
    fi
else
    echo "[STARTUP] Mode: SERVER"
    exec deno run $DENO_FLAGS $V8_FLAGS src/index.ts
fi
