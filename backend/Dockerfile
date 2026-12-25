FROM denoland/deno:latest AS base

WORKDIR /app

COPY backend/deno.jsonc backend/deno.lock ./backend/
COPY shared/ ./shared/

# Target ligero solo-worker (usado por GHCR / --docker)
FROM base AS worker
WORKDIR /app/backend
COPY backend/src/constants.ts ./src/constants.ts
COPY backend/src/db/ ./src/db/
COPY backend/src/jobs/ ./src/jobs/
COPY backend/src/lib/ ./src/lib/
COPY backend/src/services/ ./src/services/
COPY backend/src/types/ ./src/types/
COPY backend/src/worker/ ./src/worker/
COPY backend/docker-entrypoint.sh ./docker-entrypoint.sh
RUN deno cache src/worker/worker-entry.ts src/worker/worker.tsx && chmod +x docker-entrypoint.sh
ENV WORKER_MODE=1
CMD ["./docker-entrypoint.sh"]

# Target por defecto (API server + compat legacy --worker-mode)
FROM base AS server
WORKDIR /app/backend
COPY backend/src/ ./src/
RUN deno cache src/index.ts src/worker/worker-entry.ts src/worker/worker.tsx
COPY backend/ .
RUN chmod +x docker-entrypoint.sh
CMD ["./docker-entrypoint.sh"]
