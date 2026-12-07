# DumpBox — portable container build.
# Pinned to the verified registry digest of node:22.23.3-bookworm-slim
# (multi-arch index, verified 2026-11-30). Update tag and digest together only
# after verifying the digest against the registry for the intended tag.
ARG NODE_IMAGE=node:22.23.3-bookworm-slim@sha256:3ed98443660ff48413b5af19ecefce3b9d50845a901a43420d47cc63a9fddbe9
# Stage 1: build the web client in a full toolchain image.
FROM ${NODE_IMAGE} AS builder
WORKDIR /src
COPY package.json package-lock.json ./
COPY frontend/package.json frontend/package-lock.json ./frontend/
COPY tools/npm-ci-with-retry.sh ./tools/npm-ci-with-retry.sh
RUN sh tools/npm-ci-with-retry.sh
COPY frontend ./frontend
RUN npm --prefix frontend run build

# Stage 2: runtime image with compiled dependencies.
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="dumpbox server" \
      org.opencontainers.image.version="1.1.2" \
      org.opencontainers.image.description="dumpbox server component"
ENV NODE_ENV=production \
    DUMPBOX_DATA_DIR=/data \
    DUMPBOX_STORAGE_DIR=/storage \
    HOST=127.0.0.1 \
    DUMPBOX_ALLOW_WILDCARD_BIND=0 \
    PORT=3070
WORKDIR /opt/dumpbox
COPY package.json package-lock.json ./
COPY backend ./backend
COPY scripts ./scripts
COPY tools/docker-entrypoint.sh tools/npm-ci-with-retry.sh ./tools/
COPY --from=builder /src/frontend/dist ./frontend/dist
COPY LICENSE native/MPL-2.0.txt docs/THIRD-PARTY-NOTICES.md docs/THIRD-PARTY-LICENSE-TEXTS.md install.sh README.md CHANGELOG.md .env.example ./
RUN sh tools/npm-ci-with-retry.sh --omit=dev \
    && useradd --system --home-dir /opt/dumpbox --shell /usr/sbin/nologin dumpbox \
    && chmod +x tools/docker-entrypoint.sh \
    && mkdir -p /data /storage && chown -R dumpbox:dumpbox /opt/dumpbox /data /storage
USER dumpbox
EXPOSE 3070
VOLUME ["/data", "/storage"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3070)+'/api/v1/session').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tools/docker-entrypoint.sh"]
