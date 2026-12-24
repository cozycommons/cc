# Multi-stage static Go build for Cozy Arcade WebTransport + WebSocket relay.
# Follows docs/vps-resource-defaults.md: stripped binary in FROM scratch (~12 MB image, 0 MiB idle scale-to-zero).
FROM golang:1.23-alpine AS builder
WORKDIR /src
RUN apk add --no-cache ca-certificates
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/arcade-relay .

FROM scratch
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /out/arcade-relay /arcade-relay
USER 65532:65532
EXPOSE 443/udp 443/tcp
ENTRYPOINT ["/arcade-relay"]
