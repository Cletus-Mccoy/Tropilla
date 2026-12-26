# The one production dependency: openid-client (OpenID Connect sign-in, docs/AUTH.md stage 3) and its two dependencies, all MIT,
# versions from package-lock.json (about 1.1 MB). It is imported only when `oidc` is configured. The package manager stays in this
# stage; the final image has none. AUTH_MODULE is accepted for compatibility with older build commands and does nothing.
FROM node:22-alpine AS deps
WORKDIR /app
ARG AUTH_MODULE=
ARG NPM_CONFIG_REGISTRY=
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund ${NPM_CONFIG_REGISTRY:+--registry "$NPM_CONFIG_REGISTRY"}

FROM node:22-alpine AS base
LABEL org.opencontainers.image.title="tropilla" \
      org.opencontainers.image.description="One chat for all your AI agents, with live progress" \
      org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production

# Node runs the TypeScript sources directly; node_modules holds only the OpenID Connect client (above).
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY src ./src
COPY web ./web

# The hub never runs a package manager, so the ones bundled in the base image (and their dependencies, which keep turning up in
# vulnerability scans) are removed: a smaller image and nothing there to patch.
# The build id shown next to the version (Settings, /api/version): docker build --build-arg BUILD_COMMIT=$(git rev-parse --short HEAD)
ARG BUILD_COMMIT=unknown
ARG BUILD_DATE=unknown
RUN printf '{"commit":"%s","date":"%s"}' "$BUILD_COMMIT" "$BUILD_DATE" > /app/build.json

# The images the runner manager may start (docs/RUNNER.md, "Managed runners"): the release workflow builds the runner image first and
# passes its digest here (repository@sha256:...). A local build without it has no list; RUNNER_MANAGER_IMAGES then supplies one.
ARG RUNNER_IMAGE=
RUN if [ -n "$RUNNER_IMAGE" ]; then \
      printf '{"codex":"%s","qwen-code":"%s","opencode":"%s","claude-code":"%s"}' "$RUNNER_IMAGE" "$RUNNER_IMAGE" "$RUNNER_IMAGE" "$RUNNER_IMAGE" > /app/runner-images.json; \
    fi

# Take the fixed system packages even when the base image tag has not been rebuilt yet (the container scan in CI fails on them).
RUN apk upgrade --no-cache

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /data && chown node:node /data \
 && mkdir -p /config && echo '{}' > /config/config.json
# /config/config.json is an empty default (the built-in demo agent), so a bare `docker run` starts; mount your own file over it.
USER node
ENV TROPILLA_HOST=0.0.0.0 \
    TROPILLA_PORT=8787 \
    TROPILLA_DATA_DIR=/data \
    TROPILLA_CONFIG=/config/config.json
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1

# Binding 0.0.0.0 requires tokenEnv in the config; the server refuses otherwise.
CMD ["node", "src/server/index.ts"]
