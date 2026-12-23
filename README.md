# bloodlet

[![License: MIT](https://img.shields.io/badge/License-MIT-crimson.svg)](./LICENSE)

**A native [Blood](https://github.com/anomalyco/blood) HTTP/1.1 + WebSocket server engine for Nuxt 5.**

> **Experimental project.** `bloodlet` is an open-source experiment built in homage to [Nuxt](https://nuxt.com), [Nitro](https://nitro.build), and [Blood](https://github.com/anomalyco/blood). Blood itself is pre-alpha (`0.0.19`), and `bloodlet` targets long-lived native server hosts rather than serverless/edge presets. Use it to explore, benchmark, hack on native Nuxt server engines, or steal ideas from.

---

## Why

Nuxt 5 decouples the server builder behind `server.builder`. `bloodlet` swaps in a **~930 KB native Blood binary** as the HTTP/1.1 + WebSocket edge reactor in front of a supervised pool of thin Node.js workers running Vue SSR and your unmodified TypeScript `server/` handlers — while letting you drop into **native `.blood` endpoints** (`server/api/*.blood`) whenever you want zero-JS, zero-IPC handlers compiled directly into the server binary.

```text
Client HTTP / WS
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  bloodlet (native Blood binary, ~930 KB, ~4–5 MB RSS, kqueue / epoll)   │
│                                                                         │
│  1. Static assets (public/, /_nuxt/*, prerendered HTML)                 │
│     • Pre-encoded wire buffers (Brotli + Gzip + identity), ETag/304     │
│     • 64 KiB chunked disk streaming + Range 206/416 for files > 1 MiB   │
│  2. Route rules (redirects w/ **, headers, CORS, true background SWR)   │
│  3. Opt-in native .blood routes (server/api/*.blood, server/routes/*)   │
│  4. RFC 6455 WebSocket termination & framing                            │
│  5. Supervised worker pool over multiplexed binary AF_UNIX              │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ binary frames (HTTP / Proxy / WS / SWR)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Thin Node.js Worker Pool (BLOODLET_WORKERS=1|N|auto, auto-respawn)     │
│  • Vue SSR (server/index.mjs) + render:html / render:response hooks     │
│  • Unmodified TS server/{api,routes,middleware,plugins,tasks,utils}/*   │
│  • Nitro runtime parity (useStorage, defineCached*, runTask, WS, H3)    │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Benchmarks (Nitro v3 vs. Bloodlet)

Measured on Apple Silicon (`macOS`, Node `v24.22.1`, Blood `0.0.19`, `c=20`, `2500ms` per scenario, `1` worker, interleaved A/B + B/A runs, `0` errors). Memory reports **both** full process-tree RSS (Bloodlet + JS worker) and Bloodlet self RSS.

| Metric / Scenario | Nitro v3 (`node`) | Bloodlet (`bloodlet`) | Delta |
| --- | --- | --- | --- |
| **Static (`/hello.txt`)** | 42.4–45.1k r/s (`p95 0.6–0.7ms`) | **99.6–100.1k r/s (`p95 0.3ms`)** | **~2.3× faster** |
| **JSON API (`/api/ping`, unmodified `.ts`)** | 73.3–74.3k r/s (`p95 0.5ms`) | **94.3–94.8k r/s (`p95 0.3ms`)** | **~1.28× faster** |
| **Cached API (`/api/cached`, SWR)** | 53.5–54.7k r/s (`p95 0.6ms`) | **106.4–107.9k r/s (`p95 0.2ms`)** | **~2.0× faster** |
| **Native `.blood` (`/api/native-ping`)** | — | **105.2–107.4k r/s (`p95 0.3ms`)** | Zero JS / zero IPC |
| **Dynamic SSR (`/`)** | 10.5k r/s (`p95 4.2–4.4ms`) | **10.1–10.3k r/s (`p95 4.4–4.5ms`)** | Parity (Vue SSR bound) |
| **RSS tree (idle → loaded)** | 63.6 → 327–347 MB | **68.0 → 309–312 MB** | **15–35 MB leaner** |
| **RSS self (idle → loaded)** | 63.6 → 327–347 MB | **4.4 → 5.4 MB** | Native edge |
| **Conformance suite** | **40 / 40** | **43 / 43** | 100% parity + 3 native |

Reproduce locally:

```bash
GYM_BUILDERS=nitro,blood pnpm gym
GYM_BUILDERS=nitro,blood pnpm bench
```

---

## Feature Parity

- **Drop-in Nuxt 5 builder:** set `server: { builder: 'bloodlet' }` in `nuxt.config.ts`.
- **Full `server/` directory conventions:** `server/api/`, `server/routes/`, `server/middleware/`, `server/plugins/` (including `render:html` & `render:response` hooks), `server/tasks/` (`defineTask`, `runTask`, `scheduledTasks`), `server/utils/` (auto-imported), and `server/assets/`.
- **Nitro v3 runtime shims:** `nitro`, `nitro/storage`, `nitro/kv`, `nitro/cache` (`defineCachedFunction`, `defineCachedHandler`), `nitro/task`, `nitro/app`, and `nitro/h3`.
- **Route rules in native Blood:** exact & wildcard `/**` redirects (preserving query strings), custom headers, CORS, true background SWR revalidation, reverse proxy (`proxy: 'https://.../**'`), `ssr: false` SPA shells, and `prerender: true`.
- **Static asset serving:** pre-encoded Brotli (`.br`) + Gzip + identity wire buffers, strong ETag + `If-None-Match` (`304`), byte `Range` (`206` / `416`), and 64 KiB chunked disk streaming for files `> 1 MiB`.
- **RFC 6455 WebSockets:** `defineWebSocketHandler` with native framing in Blood bridged over binary `AF_UNIX`.
- **Production hardening:** multi-worker pool (`BLOODLET_WORKERS=auto|N`), automatic crash supervision & respawn (failing in-flight requests cleanly with `502` and respawning without dropping cached/static traffic), `SO_REUSEPORT`, `X-Forwarded-*` trust flag, optional Prometheus `/_bloodlet/metrics`, optional JSON access logs, `nuxt dev`, and `nuxt generate`.
- **Self-contained `.output/`:** `nuxt build` bundles `.output/server/bloodlet` and `.output/server/start.mjs` so you can boot with `node .output/server/start.mjs` or launch `.output/server/bloodlet` directly.

### Preset Policy (No Serverless/Edge Emulation)

`bloodlet` is intentionally built for long-lived native server hosts (bare metal, VMs, Docker, Fly, Railway, etc.). If `nitro.preset` or `NITRO_PRESET` is set to a serverless/edge preset (such as `cloudflare-pages`, `vercel`, `netlify`, `aws-lambda`), **`bloodlet` fails loudly at build time** instead of pretending to support it.

---

## Opt-In Native `.blood` Endpoints

Drop `.blood` files alongside your TypeScript handlers in `server/api/` or `server/routes/`:

```blood
// server/api/native-items/[id].get.blood
pub fn handle(req: NativeRequest) -> NativeResponse {
    let id: str = req.param("id") ?? "missing"
    let res: NativeResponse = NativeResponse.json(200u16, "{\"id\":\"${id}\",\"native\":true}")
    NativeResponse.with_header(move res, "x-bloodlet-native", "1")
}
```

During `nuxt build`, `bloodlet`:
1. Scans `server/api/**/*.blood` and `server/routes/**/*.blood` (supporting HTTP method suffixes, `:param`, and `[...slug]`).
2. Generates `generated_routes.blood` in `.nuxt/bloodlet-native-build/` and compiles a specialized `.output/server/bloodlet` binary via `blood build --opt 3 --lto thin`.
3. Emits `.nuxt/types/bloodlet-routes.d.ts` augmenting Nuxt's `InternalApi` types.

When a project has no `.blood` routes, `bloodlet` skips compilation and copies the prebuilt base binary in milliseconds.

---

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind IPv4 address (`0.0.0.0` for all interfaces) |
| `PORT` | `3000` | Listen port |
| `BLOODLET_MANIFEST` | `blood/manifest.json` | Path to build manifest (auto-set by `start.mjs`) |
| `BLOODLET_WORKERS` | `1` | Number of JS worker processes (`1`–`16`, or `auto` for CPU count) |
| `BLOODLET_REUSEPORT` | `0` | Set `1` to enable `SO_REUSEPORT` on the TCP listener |
| `BLOODLET_METRICS` | `0` | Set `1` to expose Prometheus metrics at `GET /_bloodlet/metrics` |
| `BLOODLET_ACCESS_LOG` | `0` | Set `1` to emit structured JSON access logs on stderr |
| `BLOODLET_TRUST_PROXY` | `0` | Set `1` to trust `X-Forwarded-*` headers |
| `NUXT_*` | — | Standard Nuxt runtimeConfig overrides (forwarded to workers) |

---

## Development & Running the Gym

Prerequisites:
- Node.js `22+` and `pnpm` `10+`
- `blood` CLI (`0.0.19+`) on `PATH` (see [anomalyco/blood](https://github.com/anomalyco/blood))

```bash
pnpm install

# Check, lint (0 findings), unit test, and build the native Blood engine
pnpm test:blood
pnpm build:blood

# Run the 43-test Nuxt 5 conformance suite (Nitro vs. Bloodlet)
GYM_BUILDERS=nitro,blood pnpm gym

# Run extra E2E checks (preset guard, nuxt dev, nuxt generate, crash respawn, multi-worker)
pnpm test:extras

# Run head-to-head benchmarks
GYM_BUILDERS=nitro,blood pnpm bench
```

---

## Repository Layout

- [`packages/bloodlet/`](./packages/bloodlet) — The Nuxt 5 `server.builder` package (`src/` TypeScript builder/runtime + `blood/` native Blood HTTP/WS reactor).
- [`apps/fixture/`](./apps/fixture) — Comprehensive Nuxt 5 conformance & benchmark fixture app (SSR, streaming, middleware, routeRules, storage, caching, plugins, tasks, utils, uploads, WebSockets, native `.blood` routes).
- [`tests/conformance.test.ts`](./tests/conformance.test.ts) — 43-test conformance suite shared across Nitro and Bloodlet.
- [`scripts/`](./scripts) — Gym runner, extra parity/resilience verifier, and head-to-head benchmark harness.

## License

[MIT](./LICENSE) © 2026 ByteWave Co.
