FROM --platform=$BUILDPLATFORM docker.io/library/alpine:3.24.4 AS upstream
ARG POCKETBASE_VERSION
ARG TARGETARCH
RUN set -eu; \
    : "${POCKETBASE_VERSION:?}"; \
    case "$TARGETARCH" in \
      amd64) checksum=ee919171755ee3fadec1dbf127010263157b6390fb4b1158902a5b1d8a816156 ;; \
      arm64) checksum=81c07246885c3f257f6b325b65fb9658341e576bbb638cc0eedc1059849a169b ;; \
      *) echo "Unsupported PocketBase architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    apk add --no-cache ca-certificates; \
    wget -O /tmp/pocketbase.zip "https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v${POCKETBASE_VERSION}/pocketbase_${POCKETBASE_VERSION}_linux_${TARGETARCH}.zip"; \
    printf '%s  %s\n' "$checksum" /tmp/pocketbase.zip | sha256sum -c -; \
    mkdir -p /pb/pb_hooks; \
    unzip -j /tmp/pocketbase.zip pocketbase LICENSE.md -d /pb; \
    chmod 0755 /pb/pocketbase

FROM scratch
COPY --from=upstream /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=upstream /pb /pb
WORKDIR /pb
USER 1000:1000
ENTRYPOINT ["/pb/pocketbase"]
CMD ["serve", "--http=0.0.0.0:8090", "--dev=false", "--automigrate=false", "--hooksWatch=false"]
