FROM denoland/deno:latest AS base

WORKDIR /app

COPY deno.jsonc deno.lock ./

# Target ligero solo-worker (usado por GHCR / --docker)
FROM base AS worker
COPY src/constants.ts ./src/constants.ts
COPY src/db/ ./src/db/
COPY src/jobs/ ./src/jobs/
COPY src/lib/ ./src/lib/
COPY src/services/ ./src/services/
COPY src/types/ ./src/types/
COPY src/worker/ ./src/worker/
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN deno cache src/worker/worker-entry.ts src/worker/worker.tsx && chmod +x docker-entrypoint.sh
ENV WORKER_MODE=1
CMD ["./docker-entrypoint.sh"]

# Target por defecto (API server + compat legacy --worker-mode, Render root=backend)
FROM base AS server
COPY src/ ./src/
RUN deno cache src/index.ts src/worker/worker-entry.ts src/worker/worker.tsx
COPY . .
RUN chmod +x docker-entrypoint.sh
CMD ["./docker-entrypoint.sh"]
