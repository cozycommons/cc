FROM node:22-bookworm-slim AS web
WORKDIR /repo/projects/commons/web
COPY --chmod=644 projects/commons/web/package.json projects/commons/web/package-lock.json ./
RUN npm ci --ignore-scripts
COPY projects/commons/web/chat.html projects/commons/web/vite.chat.config.js projects/commons/web/postcss.config.js ./
COPY projects/commons/web/src/chat ./src/chat
COPY projects/commons/web/src/json-render ./src/json-render
COPY projects/commons/web/src/components/ui ./src/components/ui
COPY projects/commons/web/src/lib ./src/lib
COPY projects/commons/web/src/design/commons-theme.css projects/commons/web/src/design/shadcn-theme.css ./src/design/
COPY packages/design-system/commons/tokens.css packages/design-system/commons/geist-latin.woff2 /repo/packages/design-system/commons/
RUN npm run build:chat

FROM node:24-alpine
WORKDIR /app
COPY --chmod=644 projects/chat/package.json projects/chat/package-lock.json ./
# Node loads neither type declarations nor source maps. Remove them in this layer, so they never take up space.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
    && rm -rf /root/.npm \
    && find node_modules -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' \) -delete
COPY --chmod=644 projects/chat/auth.mjs projects/chat/server.mjs ./
COPY --from=web /repo/projects/commons/web/dist-chat /app/web
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production NODE_OPTIONS="--max-old-space-size=96" PORT=4100 CHAT_DATA_DIR=/data CHAT_WEB_DIR=/app/web
USER 1000:1000
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["node", "-e", "fetch(\"http://127.0.0.1:\" + process.env.PORT + \"/healthz\").then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.mjs"]
