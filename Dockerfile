# DumpBox — portable container build.
# The base image is pinned; CI/release builds should pass an explicit digest via
# NODE_IMAGE for fully reproducible images. No floating `latest` tag is used.
ARG NODE_IMAGE=node:22.23.3-bookworm-slim
# Stage 1: build the web client in a full toolchain image.
FROM ${NODE_IMAGE} AS builder
WORKDIR /src
COPY package.json package-lock.json ./
COPY frontend/package.json frontend/package-lock.json ./frontend/
RUN npm ci
COPY frontend ./frontend
RUN npm --prefix frontend run build

# Stage 2: runtime image with compiled dependencies.
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="dumpbox server" \
      org.opencontainers.image.version="1.0.0" \
      org.opencontainers.image.description="dumpbox server component"
ENV NODE_ENV=production \
    DUMPBOX_DATA_DIR=/data \
    DUMPBOX_STORAGE_DIR=/storage \
    HOST=0.0.0.0 \
    DUMPBOX_ALLOW_WILDCARD_BIND=1 \
    PORT=3070
WORKDIR /opt/dumpbox
COPY package.json package-lock.json ./
COPY backend ./backend
COPY scripts ./scripts
COPY tools/docker-entrypoint.sh ./tools/docker-entrypoint.sh
COPY --from=builder /src/frontend/dist ./frontend/dist
COPY install.sh README.md CHANGELOG.md .env.example ./
RUN npm ci --omit=dev && useradd --system --home-dir /opt/dumpbox --shell /usr/sbin/nologin dumpbox \
    && chmod +x tools/docker-entrypoint.sh \
    && mkdir -p /data /storage && chown -R dumpbox:dumpbox /opt/dumpbox /data /storage
USER dumpbox
EXPOSE 3070
VOLUME ["/data", "/storage"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3070/api/v1/session').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tools/docker-entrypoint.sh"]
