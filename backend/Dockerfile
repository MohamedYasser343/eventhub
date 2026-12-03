# Lecture 31: one immutable backend image for every role (API, workers, one-off migrate/storage-init).
# Stage 1 compiles TypeScript with the dev toolchain; stage 2 contains only compiled JS, migrations and
# PRODUCTION dependencies (no tsx/typescript/redocly/prism), so what gets scanned is what actually runs.
# No secrets are baked in: configuration arrives through environment variables at run time (lecture 17/28).
# The base image is pinned by digest; bump it deliberately (and re-scan) instead of floating with the tag.
ARG NODE_IMAGE=node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# Manifests before sources: the dependency layer is reused until package*.json changes.
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Lecture 28: bind all interfaces inside the container (the default 127.0.0.1 is unreachable through a published port).
ENV HOST=0.0.0.0
COPY package.json package-lock.json ./
# Production deps only; then REMOVE the package managers: nothing runs npm/yarn at runtime, and the first CI scan
# found 19 HIGH CVEs in npm's bundled `tar` alone. `apk upgrade` applies Alpine security fixes released after the
# pinned base digest (7 HIGH in busybox/openssl on the first scan); bumping the base digest is the cleaner long-term fix.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && apk upgrade --no-cache
COPY --from=build /app/dist ./dist
# dist/db/migrate.js resolves ../../migrations/ -> /app/migrations (same depth as src/db/migrate.ts).
COPY migrations ./migrations
ARG REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/MohamedYasser343/eventhub" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.description="EventHub backend (learning project)"
USER node
# exec form + `node` as PID 1: SIGTERM reaches the app's own shutdown handler directly (no npm/sh wrapper).
# Default role = API. Other roles override the command explicitly (see deploy/compose.yml):
#   node dist/db/migrate.js | node dist/storage/init-main.js | node dist/jobs/worker-main.js | node dist/modules/webhooks/worker-main.js
CMD ["node", "dist/server.js"]
