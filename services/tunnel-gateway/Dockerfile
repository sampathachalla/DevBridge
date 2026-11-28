FROM alpine:3.21

ARG FRP_VERSION=0.61.1
ARG TARGETARCH

RUN apk add --no-cache ca-certificates wget \
    && case "${TARGETARCH}" in \
         amd64) FRP_ARCH="amd64" ;; \
         arm64) FRP_ARCH="arm64" ;; \
         *) echo "Unsupported arch: ${TARGETARCH}" && exit 1 ;; \
       esac \
    && wget -qO /tmp/frp.tar.gz "https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_${FRP_ARCH}.tar.gz" \
    && tar -xzf /tmp/frp.tar.gz -C /tmp \
    && mv "/tmp/frp_${FRP_VERSION}_linux_${FRP_ARCH}/frps" /usr/local/bin/frps \
    && chmod +x /usr/local/bin/frps \
    && rm -rf /tmp/frp* \
    && addgroup -S frp && adduser -S -G frp frp \
    && mkdir -p /etc/frp && chown -R frp:frp /etc/frp

USER frp

EXPOSE 7000 8080

ENTRYPOINT ["/usr/local/bin/frps"]
CMD ["-c", "/etc/frp/frps.toml"]
