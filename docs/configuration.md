# Configuration & Deployment

## Build requirements

The local tarball includes Blood source and its dependency lockfile. Install Blood 0.0.19 or set `BLOOD_CLI_BIN` to its absolute path. Source builds run `blood pkg fetch` before compilation. The first build needs Git and network access to fetch the locked dependencies.

On Apple Silicon, install the Xcode Command Line Tools. On Linux use Clang 19 and LLD 19. Clang 16 failed to compile the generated LLVM IR in our ARM64 tests. These commands install the prerequisites on Debian 12.

```sh
apt-get update
apt-get install -y --no-install-recommends clang-19 lld-19 libc6-dev git ca-certificates
export PATH="/usr/lib/llvm-19/bin:$PATH"
```

A build without native routes can instead use `BLOODLET_SERVER_BIN` pointing to a compatible executable built with `pnpm build:blood`. Keep this override out of the deployed environment so the launcher uses the bundled executable.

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

## Shared storage

Each Node worker has its own memory store, including the default cache. A restart drops that worker's in-memory state. Bloodlet prints a reminder when starting more than one worker.

For read-after-write consistency on one host, configure the mounts used by your handlers in `nuxt.config.ts`. The following example shares `useStorage('data')` between workers.

```ts
export default defineNuxtConfig({
  server: { builder: 'bloodlet' },
  nitro: {
    kv: {
      data: { driver: 'fs-lite', base: '.data/data' },
    },
  },
})
```

Relative paths resolve from the server's working directory at runtime. For containers, use an absolute path on a writable volume. File writes use atomic replacement. Concurrent read-modify-write operations still need separate coordination. Use a distinct directory for each mount and each application.

## Compatibility

| Feature | Support |
| --- | --- |
| Nuxt 5.0.0-alpha.0 SSR, TypeScript routes, middleware, plugins and tasks | Covered by the fixture |
| Native handlers | Compiled for production. Dev warns about them. JS middleware does not run on these routes. |
| Storage | `memory` per worker, `fs` and `fs-lite` on a shared filesystem. `nitro.kv` takes precedence over matching legacy `nitro.storage` entries. |
| Cached handlers | Buffered responses, including binary bodies. Use ordinary handlers for live streams. |
| Deployment | Long-lived Linux or macOS hosts with Node. Build a separate binary for each platform. |

## Preset policy

Bloodlet targets long-lived native server hosts only. If `nitro.preset` or `NITRO_PRESET` is set to any serverless/edge target (such as `cloudflare-pages`, `vercel`, `netlify`, or `aws-lambda`), the build fails loudly with an explicit diagnostic rather than emulating that runtime.

Supported built-in `nitro.storage` / `nitro.kv` drivers are `memory` and `fs` / `fs-lite`. Unsupported external drivers fail loudly at build time.
