# Tunnel sidecar for deployed public services (research.md R-13). Build from this directory:
#   docker buildx build --platform linux/amd64,linux/arm64 -t <registry>/infrabridge-tunnel-client:<tag> --push .
# then set FRPC_IMAGE on the deployment controller to the pushed image@sha256 digest.
FROM alpine:3.21

ARG FRP_VERSION=0.61.1
# From frp_sha256_checksums.txt of the v0.61.1 release; a different download fails the build.
ARG FRP_SHA256_AMD64=bff260b68ca7b1461182a46c4f34e9709ba32764eed30a15dd94ac97f50a2c40
ARG FRP_SHA256_ARM64=af6366f2b43920ebfe6235dba6060770399ed1fb18601e5818552bd46a7621f8
ARG TARGETARCH

RUN apk add --no-cache ca-certificates curl jq \
    && case "${TARGETARCH}" in \
         amd64) FRP_ARCH="amd64"; FRP_SHA256="${FRP_SHA256_AMD64}" ;; \
         arm64) FRP_ARCH="arm64"; FRP_SHA256="${FRP_SHA256_ARM64}" ;; \
         *) echo "Unsupported arch: ${TARGETARCH}" && exit 1 ;; \
       esac \
    && curl -fsSLo /tmp/frp.tar.gz "https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_${FRP_ARCH}.tar.gz" \
    && echo "${FRP_SHA256}  /tmp/frp.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/frp.tar.gz -C /tmp \
    && mv "/tmp/frp_${FRP_VERSION}_linux_${FRP_ARCH}/frpc" /usr/local/bin/frpc \
    && chmod +x /usr/local/bin/frpc \
    && rm -rf /tmp/frp* \
    && addgroup -S frp && adduser -S -G frp frp

COPY ib-tunnel.sh /usr/local/bin/ib-tunnel
RUN chmod 0755 /usr/local/bin/ib-tunnel

USER frp

ENTRYPOINT ["/usr/local/bin/ib-tunnel"]
