# Bloodlet Native Server Contract & Wire Protocol (v2)

`bloodlet` plugs into Nuxt 5 via `server: { builder: 'bloodlet' }` and compiles a self-contained `.output/` directory backed by a native Blood binary (`packages/bloodlet/blood`).

## Build Output Contract (`.output/`)

`nuxt build` (and `nuxt generate`) emits:
- `public/` — static client assets (`/_nuxt/*`, `public/*`, prerendered HTML) plus build-time Brotli sidecars (`*.br`) for compressible assets (`256 B`–`1 MiB`).
- `server/bloodlet` — self-contained native Blood binary (compiled with `--opt 3 --lto thin` when native endpoints exist or no prebuilt base binary is available).
- `server/start.mjs` — standalone Node launcher that spawns `./bloodlet` with `BLOODLET_MANIFEST=../blood/manifest.json` and forwards signals.
- `server/worker.mjs` — thin multiplexed `AF_UNIX` worker connecting to Bloodlet and running `./index.mjs`.
- `server/index.mjs` — Vite-compiled Web-standard `{ fetch }` Nuxt 5 SSR + server handler bundle (optional for pure `nuxt generate` outputs).
- `blood/manifest.json` — machine-readable manifest describing `baseURL`, `publicDir`, `publicFiles`, `routeRules`, `workerEntry`, `nativeRoutes`, and `runtimeConfigKeys`.

## Request Dispatch Order in Bloodlet

1. **Metrics (`/_bloodlet/metrics`)** — served directly when `BLOODLET_METRICS=1`.
2. **Route rules (`redirect`)** — exact and `/**` wildcard redirects preserving query strings.
3. **Static assets (`publicFiles`)**:
   - Files `<= 1 MiB`: pre-encoded into HTTP/1.1 wire buffers at startup (identity, Gzip via `std.compress.gzip`, and Brotli from build-time `.br` sidecars), served with `ETag`, `304`, and `Range` (`206`/`416`) directly from RAM.
   - Files `> 1 MiB`: streamed lazily from disk in `64 KiB` chunks per `ClientSlot` (`file_fd`) with full `ETag`/`304`/`Range` support.
4. **SWR cache (`routeRules.*.swr`)** — fresh hits served directly from pre-encoded wire buffers; stale hits served immediately while triggering a single-flight background refresh (`BG_SWR_BIT` request ID).
5. **Opt-in native `.blood` endpoints** — dispatched synchronously via `dispatch_generated_native_route` with zero JS and zero IPC.
6. **RFC 6455 WebSockets** — upgraded natively in Blood (`http.websocket_accept_key`, `http.ws_decode_frame`, `http.ws_encode_frame_into`) and bridged to worker `defineWebSocketHandler` hooks.
7. **Reverse proxy (`routeRules.*.proxy`) & dynamic SSR / JS `server/` routes** — multiplexed over non-blocking `AF_UNIX` sockets to the supervised worker pool (least in-flight requests, round-robin for ties).

## Multiplexed Binary `AF_UNIX` Protocol (v2)

All integers are little-endian unsigned. `reqId` encodes `(clientSlotIdx << 12) | slotGen`, except when bit 31 (`0x80000000`) is set, which denotes a background SWR revalidation flight.

### Bloodlet → Worker (`B2W_*`)

| Kind | Name | Wire Layout |
| --- | --- | --- |
| `1` | `B2W_HTTP` | `[1][reqId:u32][method:u8][targetLen:u32][hdrLen:u32][bodyLen:u32][target][hdrs][body]` |
| `2` | `B2W_PROXY` | `[2][reqId:u32][method:u8][urlLen:u32][hdrLen:u32][bodyLen:u32][url][hdrs][body]` |
| `5` | `B2W_WS_OPEN` | `[5][reqId:u32][targetLen:u32][hdrLen:u32][target][hdrs]` |
| `6` | `B2W_WS_MSG` | `[6][reqId:u32][opcode:u8][len:u32][payload]` |
| `7` | `B2W_WS_CLOSE` | `[7][reqId:u32][code:u16]` |
| `8` | `B2W_CANCEL` | `[8][reqId:u32]` |

### Worker → Bloodlet (`W2B_*`)

| Kind | Name | Wire Layout |
| --- | --- | --- |
| `0` | `W2B_HELLO` | `[0][workerIdx:u32]` |
| `1` | `W2B_FULL` | `[1][reqId:u32][status:u16][hdrLen:u32][bodyLen:u32][hdrs][body]` |
| `2` | `W2B_STREAM_HEAD` | `[2][reqId:u32][status:u16][hdrLen:u32][hdrs]` |
| `3` | `W2B_STREAM_CHUNK` | `[3][reqId:u32][len:u32][chunk]` |
| `4` | `W2B_STREAM_END` | `[4][reqId:u32]` |
| `5` | `W2B_WS_ACCEPT` | `[5][reqId:u32]` |
| `6` | `W2B_WS_MSG` | `[6][reqId:u32][opcode:u8][len:u32][payload]` |
| `7` | `W2B_WS_CLOSE` | `[7][reqId:u32][code:u16]` |
| `8` | `W2B_WS_REJECT` | `[8][reqId:u32][status:u16]` |
| `9` | `W2B_STREAM_ABORT` | `[9][reqId:u32]` |

## Worker Supervision

Bloodlet registers its non-blocking `AF_UNIX` listener socket on `kqueue`/`epoll` for the lifetime of the server. Each worker connects and sends a 5-byte `W2B_HELLO` frame identifying its slot index. During startup, Bloodlet polls the listener and `try_wait()`s every child under `BLOODLET_WORKER_STARTUP_MS` so crashing boot plugins fail fast with non-zero exit. If any worker socket hits EOF or errors at runtime:
1. Pre-commit in-flight HTTP clients receive `502 Bad Gateway`; mid-stream chunked clients are closed cleanly without injecting HTTP bytes; open WebSockets receive a `1011` Close frame; background SWR flights owned by that worker are reset.
2. Bloodlet spawns a replacement worker non-blockingly (with exponential backoff on crash loops) while unrelated workers, static files, SWR cache, and native `.blood` routes continue serving with zero reactor stall.
3. Once the replacement connects and sends `W2B_HELLO`, Bloodlet re-attaches the slot and increments `bloodlet_worker_restarts_total`.
