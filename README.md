<div align="center">

<img src="assets/header.svg" alt="Bloodlet" width="340">

**A native [Blood](https://github.com/anomalyco/blood) HTTP/1.1 + WebSocket server engine for Nuxt 5.**

[Get started](#get-started) · [How it works](#how-it-works) · [Benchmarks](#benchmarks) · [Native routes](docs/native-routes.md) · [Configuration](docs/configuration.md)

</div>

<br>

> [!NOTE]
> **Experimental.** Built on [Blood](https://github.com/anomalyco/blood) (`0.0.19`, pre-alpha). Targets long-lived native server hosts rather than serverless or edge presets.

Nuxt 5 decouples the server engine behind `server.builder`. Bloodlet drops a **~1 MB native Blood binary** in front of a supervised pool of thin Node.js workers — serving static assets, route rules, SWR cache hits, and WebSocket framing natively while keeping your Vue SSR and TypeScript `server/` handlers untouched.

When you want zero-JS, zero-IPC speed on a hot endpoint, drop a `.blood` file right next to your TypeScript routes.

## Get started

Use Node 24, pnpm 11 and [Blood 0.0.19](https://github.com/anomalyco/blood/releases/tag/v0.0.19) on the build machine. Bloodlet currently targets Nuxt `5.0.0-alpha.0`. Build on the same OS and architecture as your server. See the [compiler prerequisites](docs/configuration.md#build-requirements) for Linux and macOS.

From this checkout, create a local tarball with the compiled TypeScript and native source.

```sh
pnpm install --frozen-lockfile
pnpm pack:local
```

In your Nuxt app, install that file and set the builder in `nuxt.config.ts`.

```sh
pnpm add -D /path/to/bloodlet/results/bloodlet-0.1.0.tgz
```

```ts
export default defineNuxtConfig({
  server: {
    builder: 'bloodlet',
  },
})
```

Build and boot the self-contained `.output/` directory:

```sh
pnpm exec nuxt build
node .output/server/start.mjs
```

Bloodlet bundles `.output/server/bloodlet`, `.output/server/start.mjs`, and a relative manifest so `.output/` can be moved freely or copied into a minimal Docker stage.

[Configuration & env vars](docs/configuration.md) · [Wire protocol](packages/bloodlet/blood/PROTOCOL.md) · [Fixture app](apps/fixture/)

## Native `.blood` endpoints

Drop `.blood` files into `server/api/` or `server/routes/` alongside your TypeScript handlers. Save as `server/api/items/[id].get.blood`:

```rust
pub fn handle(req: NativeRequest) -> NativeResponse {
    let id: str = req.param("id") ?? "missing"
    let res: NativeResponse = NativeResponse.json(200u16, "{\"id\":\"${id}\",\"native\":true}")
    NativeResponse.with_header(move res, "x-bloodlet-native", "1")
}
```

During `nuxt build`, Bloodlet compiles matching `.blood` endpoints straight into `.output/server/bloodlet` (`--opt 3 --lto thin`) and registers their route types in `.nuxt/types/bloodlet-routes.d.ts`. Apps without native routes use a local prebuilt binary when available or compile the packaged source. Set `BLOODLET_SERVER_BIN` during the build to supply your own binary. The running app only needs Node and the matching `.output/` directory.

[Native routes guide](docs/native-routes.md)

## How it works

<p align="center">
  <img src="assets/architecture.svg" alt="How Bloodlet serves a Nuxt 5 request" width="820">
</p>

## Benchmarks

<p align="center">
  <img src="assets/benchmarks.svg" alt="Bloodlet vs Nitro v3 throughput and memory benchmarks" width="820">
</p>

Measured on Apple Silicon (`macOS`, Node `v24.22.1`, Blood `0.0.19`) across truly interleaved A/B + B/A passes with 3 client worker threads (`c=60`, `2500ms` per scenario, response bodies checked before timing, `0` errors). Bloodlet runs 2 processes (the native binary + 1 Node worker) vs Nitro's 1 Node process; full process-tree RSS and Bloodlet self RSS are both reported above. Scaling to `BLOODLET_WORKERS=2` with least-in-flight scheduling reaches `16.6k r/s` (`7.5ms` p95) on dynamic Vue SSR (`/`).

## What you get

- **[Self-hosted Nitro compatibility](docs/configuration.md#compatibility).** `server/api/`, `server/routes/`, `server/middleware/`, `server/plugins/` (including `render:html` & `render:response`), `server/tasks/`, `server/utils/` auto-imports, `server/assets/`, and `nitro/*` runtime modules (`useStorage`, `defineCached*`, `runTask`, `defineWebSocketHandler`).
- **Native static & route rules.** Pre-encoded Brotli + Gzip + identity wire buffers, `ETag`/`304`, `Range`/`206`/`416`, 64 KiB chunked disk streaming for files `> 1 MiB`, wildcard redirects, CORS, reverse proxy, and byte-bounded background SWR with RFC 9111 cookie/auth isolation.
- **Supervised worker pool.** Scale with `BLOODLET_WORKERS=auto|N` and least-in-flight dispatch. Worker crashes fail only pre-commit in-flight requests (`502`), cleanly close mid-stream or WebSocket connections, and respawn asynchronously with backoff while static, SWR, and native traffic keep serving.
- **No serverless/edge emulation.** Bloodlet targets long-lived hosts (bare metal, VMs, Docker, Fly, Railway). Setting `nitro.preset` or `NITRO_PRESET` to an unsupported preset such as `cloudflare-pages` or `vercel` exits loudly at build time.
- **Built-in conformance gym.** Run the packaged-app smoke test, conformance suites, resilience checks, and benchmarks locally. The current benchmark checks response content throughout each timed pass.

```sh
pnpm install
pnpm build:pkg && pnpm test:blood && pnpm build:blood
pnpm test:consumer
pnpm gym
pnpm test:extras
BENCH_CLIENTS=3 BENCH_CONCURRENCY=60 GYM_BUILDERS=nitro,blood pnpm bench
```

---

[Configuration](docs/configuration.md) · [Native routes](docs/native-routes.md) · [Wire protocol](packages/bloodlet/blood/PROTOCOL.md) · [MIT](LICENSE) © 2026 Bytewave
