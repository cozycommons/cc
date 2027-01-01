# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS build
ENV SOURCE_COMMIT=
WORKDIR /repo/projects/commons/web

# The build context is the repository root so shared design styles are available.
COPY projects/commons/web/package.json projects/commons/web/package-lock.json ./

# Install with the lockfile. The BuildKit cache mount persists npm's
# content-addressable package cache between builds, turning cold
# installs (~60-90s) into near-instant rehydration. --include=optional
# is set explicitly so the platform-specific Rollup binary (e.g.
# @rollup/rollup-linux-x64-gnu or @rollup/rollup-linux-arm64-gnu) is
# pulled from optionalDependencies — this is what the previous
# `rm -f package-lock.json && npm install` workaround was papering over.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --include=optional

COPY projects/commons/web/ ./
# The app imports hosted design systems from the repository-level packages/design-system/ tree.
# Keep that path available in the build image as new systems are added.
COPY packages/design-system/ /repo/packages/design-system/
COPY packages/canvas/ /repo/packages/canvas/
COPY packages/apartment-3d/ /repo/packages/apartment-3d/
COPY projects/workout/frontend/src/ /repo/projects/workout/frontend/src/
COPY packages/cozy-perf/src/ /repo/packages/cozy-perf/src/
# The Black Ops page and the game page share these save rules.
COPY projects/commons/backend/arcade/bo1_web/progress.mjs /repo/projects/commons/backend/arcade/bo1_web/progress.mjs
COPY projects/commons/backend/arcade/bo1_web/controls.mjs /repo/projects/commons/backend/arcade/bo1_web/controls.mjs
COPY projects/commons/backend/arcade/bo1_web/zombies-options.mjs /repo/projects/commons/backend/arcade/bo1_web/zombies-options.mjs
COPY projects/commons/backend/arcade/bo1_web/archivo-narrow.woff2 /repo/projects/commons/backend/arcade/bo1_web/archivo-narrow.woff2
COPY projects/commons/backend/arcade/bo1_web/quantico.woff2 /repo/projects/commons/backend/arcade/bo1_web/quantico.woff2
COPY projects/commons/backend/arcade/bo1_web/parts.mjs /repo/projects/commons/backend/arcade/bo1_web/parts.mjs
COPY projects/commons/backend/arcade/bo1_web/file_plan.json /repo/projects/commons/backend/arcade/bo1_web/file_plan.json
COPY projects/commons/backend/arcade/bo1_web/guest.mjs /repo/projects/commons/backend/arcade/bo1_web/guest.mjs
COPY projects/commons/backend/arcade/bo1_web/board.mjs /repo/projects/commons/backend/arcade/bo1_web/board.mjs
COPY projects/commons/backend/arcade/bo1_web/match.mjs /repo/projects/commons/backend/arcade/bo1_web/match.mjs
COPY projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs /repo/projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs
COPY projects/commons/backend/arcade/game_web/cozy-load.css /repo/projects/commons/backend/arcade/game_web/cozy-load.css
COPY projects/commons/backend/arcade/game_web/cozy-toy.mjs /repo/projects/commons/backend/arcade/game_web/cozy-toy.mjs
COPY projects/commons/backend/fridge/share_games.json /repo/projects/commons/backend/fridge/share_games.json

# Browser-visible deployment configuration is supplied explicitly at build time.
ARG VITE_API_URL
ARG VITE_SUPABASE_URL
ARG VITE_CSP_CROWDSET_UPLOAD_ORIGIN
ARG VITE_ARCADE_PLAYER_ORIGIN
ARG VITE_FRIDGE_CONTENT_ORIGIN
ARG VITE_PERF_INGEST_URL
ARG VITE_SUPABASE_ANON_KEY
ENV VITE_CSP_CROWDSET_UPLOAD_ORIGIN=${VITE_CSP_CROWDSET_UPLOAD_ORIGIN} \
    VITE_ARCADE_PLAYER_ORIGIN=${VITE_ARCADE_PLAYER_ORIGIN} \
    VITE_FRIDGE_CONTENT_ORIGIN=${VITE_FRIDGE_CONTENT_ORIGIN} \
    VITE_PERF_INGEST_URL=${VITE_PERF_INGEST_URL} \
    VITE_API_URL=${VITE_API_URL} \
    VITE_SUPABASE_URL=${VITE_SUPABASE_URL} \
    VITE_SUPABASE_ANON_KEY=${VITE_SUPABASE_ANON_KEY}

# Build mode can be overridden with a build argument.
ARG BUILD_MODE=production
RUN npm run build -- --mode ${BUILD_MODE} \
    && node scripts/check-bundle-size.js

# nginx's gzip_static serves these instead of compressing on every request, and keeps the
# originals for clients without gzip. Only assets/ is safe: stamp-version rewrites the documents
# and version.json when the container starts, so a compressed copy of those would go stale.
RUN find dist/assets -type f -size +1023c \
    \( -name '*.js' -o -name '*.mjs' -o -name '*.css' -o -name '*.svg' -o -name '*.wasm' -o -name '*.glb' -o -name '*.json' \) \
    -exec gzip -9 -k -n {} +

# The slim variant has the same nginx, envsubst and BusyBox tools, without the unused dynamic modules.
FROM nginx:stable-alpine-slim AS production
ENV PORT=80
COPY --from=build /repo/projects/commons/web/dist /usr/share/nginx/html
COPY --from=build /repo/projects/commons/web/dist/nginx.conf /etc/nginx/templates/default.conf.template
COPY projects/commons/web/stamp-version.sh /usr/local/bin/stamp-version
COPY projects/commons/web/retain-assets.sh /usr/local/bin/retain-assets
WORKDIR /usr/share/nginx/html
RUN rm nginx.conf
# "auto" counts the host's CPUs, not the container's CPU limit. grep fails the build if the stock line changes.
RUN sed -i 's/^worker_processes .*/worker_processes 2;/' /etc/nginx/nginx.conf \
    && grep -qx 'worker_processes 2;' /etc/nginx/nginx.conf
ARG GIT_SHA=
ARG SOURCE_COMMIT=
ENV IMAGE_SHA=${GIT_SHA:-${SOURCE_COMMIT:-unknown}}
RUN sh /usr/local/bin/stamp-version
EXPOSE ${PORT}
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["sh", "-c", "wget -q -O /dev/null \"http://127.0.0.1:${PORT}/healthz\""]
# The release must start even when its files cannot be kept for later.
CMD ["sh", "-c", "sh /usr/local/bin/stamp-version && envsubst '$PORT' < /etc/nginx/templates/default.conf.template > /etc/nginx/conf.d/default.conf && { timeout 30 sh /usr/local/bin/retain-assets || echo 'Could not keep the hashed files of this release' >&2; } && exec nginx -g 'daemon off;'"]
