FROM golang:1.24-alpine AS builder
WORKDIR /src

ENV GOPROXY=https://proxy.golang.org,direct

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/qingchuan .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates wget \
  && adduser -D -u 10001 app \
  && mkdir -p /data \
  && chown -R app:app /data

WORKDIR /app
COPY --from=builder /out/qingchuan /app/qingchuan

USER app
ENV PORT=8080
ENV DATA_DIR=/data
ENV TRUST_PROXY=true

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/healthz >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/app/qingchuan"]
