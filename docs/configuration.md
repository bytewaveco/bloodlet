# Configuration & Deployment

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind IPv4 address (`0.0.0.0` for all interfaces) |
| `PORT` | `3000` | Listen port (`0`–`65535`) |
| `BLOODLET_MANIFEST` | `blood/manifest.json` | Path to build manifest (auto-set by `.output/server/start.mjs`) |
| `BLOODLET_WORKERS` | `1` | JS worker pool size (`1`–`16`, or `auto` for CPU core count) |
| `BLOODLET_WORKER_BIN` | `node` | Path to the Node.js binary used for workers |
| `BLOODLET_REUSEPORT` | `0` | Set `1` to enable `SO_REUSEPORT` on the TCP listener |
| `BLOODLET_METRICS` | `0` | Set `1` to expose Prometheus metrics at `GET /_bloodlet/metrics` |
| `BLOODLET_ACCESS_LOG` | `0` | Set `1` to emit JSON-escaped access logs on stderr |
| `BLOODLET_TRUST_PROXY` | `0` | Set `1` to preserve incoming `X-Forwarded-*`, `X-Real-IP`, and `Forwarded` headers (stripped by default) |
| `BLOODLET_DRAIN_MS` | `5000` | Graceful `SIGTERM`/`SIGINT` drain deadline in milliseconds |
| `BLOODLET_REQUEST_TIMEOUT_MS` | `60000` | Per-request worker timeout in milliseconds (`504 Gateway Timeout`) |
| `BLOODLET_WORKER_STARTUP_MS` | `15000` | Startup handshake deadline per worker in milliseconds |
| `NUXT_*` | — | Standard Nuxt `runtimeConfig` overrides (forwarded to workers) |

## Relocatable `.output/`

`nuxt build` and `nuxt generate` emit relative paths into `.output/blood/manifest.json` (`../public`, `../server/worker.mjs`, `../server/index.mjs`). You can move `.output/` to another path or copy it into a clean container image and boot it with either:

```sh
node .output/server/start.mjs
```

or directly via the native binary:

```sh
BLOODLET_MANIFEST=.output/blood/manifest.json .output/server/bloodlet
```

## Preset policy

Bloodlet targets long-lived native server hosts only. If `nitro.preset` or `NITRO_PRESET` is set to any serverless/edge target (such as `cloudflare-pages`, `vercel`, `netlify`, or `aws-lambda`), the build fails loudly with an explicit diagnostic rather than emulating that runtime.

Supported built-in `nitro.storage` / `nitro.kv` drivers are `memory` and `fs` / `fs-lite`. Unsupported external drivers fail loudly at build time.
