# syntax=docker/dockerfile:1.7
#
# Rolebook decision service sidecar. Build from the repository root:
#   docker build -f packages/decision-service/Dockerfile -t rolebook-decision-service .
# Mount the configuration module (and any PEM files) read-only under /app/config.

FROM oven/bun:1.4.3@sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598 AS build
WORKDIR /src
COPY . .
RUN bun ci
RUN bun run build \
	&& bun run --cwd packages/scalars-p1 build \
	&& bun run --cwd packages/decision-service build
# A production node_modules with exactly three packages and no dev dependencies.
RUN set -eu; \
	out=/out/node_modules; \
	mkdir -p "$out/@rolebook/core" "$out/@rolebook/scalars-p1" "$out/@rolebook/decision-service"; \
	cp -R package.json dist LICENSE NOTICE "$out/@rolebook/core/"; \
	cd packages/scalars-p1 && cp -R package.json dist fixtures LICENSE NOTICE "$out/@rolebook/scalars-p1/" && cd ../..; \
	cd packages/decision-service && cp -R package.json dist LICENSE NOTICE "$out/@rolebook/decision-service/" && cd ../..; \
	find /out -name '*.map' -delete

# Node 24 matches the `engines` floor of every package in the image.
FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS runtime
LABEL org.opencontainers.image.title="rolebook-decision-service" \
	org.opencontainers.image.description="Hardened HTTP/TLS sidecar for the rolebook/decision-service/v1 Core check protocol" \
	org.opencontainers.image.source="https://github.com/rolebook-authz/rolebook" \
	org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
COPY --from=build /out/node_modules /app/node_modules
# The health probe reads the same environment and configuration module as the server, so it uses
# the scheme the listener actually opened (plain HTTP, TLS, or TLS with required client certificates).
COPY packages/decision-service/container/healthcheck.mjs /app/healthcheck.mjs
ENV NODE_ENV=production \
	PORT=8443 \
	HOST=0.0.0.0 \
	ROLEBOOK_DECISION_SERVICE_CONFIG=/app/config/decision-service.mjs
# Numeric non-root user; nothing under /app is writable, so a read-only root filesystem works.
USER 65532:65532
EXPOSE 8443
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 CMD ["node", "/app/healthcheck.mjs"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "/app/node_modules/@rolebook/decision-service/dist/server/bin.js"]
