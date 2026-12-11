FROM node:24-bookworm-slim AS build
ARG TARGETARCH
ARG OBSCURA_VERSION=0.2.9
ARG OBSCURA_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) arch=aarch64; pinned_checksum=2e3257b1d6c73c5dd39d37bc5565442cb806140427b35042d479da9d8b1235d0 ;; \
      amd64) arch=x86_64; pinned_checksum=49e252e1d030f367fd1c8cbf62a456b70cbacf4be5e848cb96f39eaec3b5aad5 ;; \
      *) exit 1 ;; \
    esac; \
    if [ "$OBSCURA_VERSION" = 0.2.9 ]; then \
      checksum="$pinned_checksum"; \
    else \
      checksum="${OBSCURA_SHA256:?Set the release SHA-256 for the selected architecture}"; \
    fi; \
    curl --fail --silent --show-error --location --retry 3 \
      "https://github.com/h4ckf0r0day/obscura/releases/download/v${OBSCURA_VERSION}/obscura-${arch}-linux-no-render.tar.gz" \
      -o /tmp/obscura.tar.gz; \
    echo "$checksum  /tmp/obscura.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/obscura /run/lx; \
    tar -xzf /tmp/obscura.tar.gz -C /opt/obscura obscura obscura-worker
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY bridge.mjs bridge.test.mjs service.mjs ./
RUN npm run build && node --test bridge.test.mjs

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /opt/obscura /opt/obscura
COPY --from=build --chown=65532:65532 /run/lx /run/lx
WORKDIR /app
COPY --from=build /build/bridge.js /build/service.mjs ./
ENTRYPOINT ["/usr/local/bin/node", "/app/service.mjs"]
