FROM node:22-alpine AS base
LABEL org.opencontainers.image.title="agent-hub" \
      org.opencontainers.image.description="Lightweight web UI to chat with multiple AI agents, with per-agent connectors that show live progress" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production

# Zero runtime dependencies: Node runs the TypeScript sources directly.
COPY package.json ./
COPY src ./src
COPY web ./web

RUN mkdir -p /data && chown node:node /data
USER node
ENV AGENT_HUB_HOST=0.0.0.0 \
    AGENT_HUB_PORT=8787 \
    AGENT_HUB_DATA_DIR=/data \
    AGENT_HUB_CONFIG=/config/config.json
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1

# Binding 0.0.0.0 requires tokenEnv in the config; the server refuses otherwise.
CMD ["node", "src/server/index.ts"]
