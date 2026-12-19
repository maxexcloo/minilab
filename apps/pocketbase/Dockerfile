# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM docker.io/library/alpine:3.25.1 AS upstream
ARG POCKETBASE_VERSION
ARG TARGETARCH
COPY checksums.txt /tmp/checksums.txt
RUN set -eu; \
    : "${POCKETBASE_VERSION:?}"; \
    cd /tmp; \
    archive="pocketbase_linux_${TARGETARCH}.zip"; \
    apk add --no-cache ca-certificates; \
    wget -O "$archive" "https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v${POCKETBASE_VERSION}/pocketbase_${POCKETBASE_VERSION}_linux_${TARGETARCH}.zip"; \
    archive_checksum=$(awk -v archive="$archive" '$2 == archive {print}' checksums.txt); \
    test -n "$archive_checksum"; \
    printf '%s\n' "$archive_checksum" | sha256sum -c -; \
    mkdir -p /pb/pb_hooks; \
    unzip -j "$archive" pocketbase LICENSE.md -d /pb; \
    chmod 0755 /pb/pocketbase

FROM scratch
COPY --from=upstream /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=upstream /pb /pb
WORKDIR /pb
USER 1000:1000
ENTRYPOINT ["/pb/pocketbase"]
CMD ["serve", "--http=0.0.0.0:8090", "--dev=false", "--automigrate=false", "--hooksWatch=false"]
