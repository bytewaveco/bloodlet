# Opt-in Native `.blood` Endpoints

Bloodlet lets you write hot-path endpoints directly in [Blood](https://github.com/anomalyco/blood) alongside your normal TypeScript `server/` handlers.

## File routing

Place `.blood` files in `server/api/` or `server/routes/`. File names follow the same conventions as Nitro/Nuxt:

| File | Method | Matched route |
| --- | --- | --- |
| `server/api/native-ping.get.blood` | `GET`, `HEAD` | `/api/native-ping` |
| `server/api/native-items/[id].get.blood` | `GET`, `HEAD` | `/api/native-items/:id` |
| `server/routes/raw/[...slug].blood` | Any | `/raw/**:slug` |

Routes are sorted by segment specificity (`static > :param > **`). If a wildcard `.blood` route would shadow a more specific TypeScript route, the build fails with a diagnostic.

## Handler signature

Each `.blood` route file exports `pub fn handle(req: NativeRequest) -> NativeResponse`:

```rust
pub fn handle(req: NativeRequest) -> NativeResponse {
    let id: str = req.param("id") ?? "missing"
    let res: NativeResponse = NativeResponse.json(200u16, "{\"id\":\"${id}\",\"native\":true}")
    NativeResponse.with_header(move res, "x-bloodlet-native", "1")
}
```

Each route compiles in its own Blood namespace. Two routes can declare helpers with the same name. You can use `NativeRequest` and `NativeResponse` directly or qualify them with `bloodlet.`.

### `NativeRequest`
- `req.method: http.Method`
- `req.path: str`
- `req.query: str`
- `req.param(name: str) -> Option<str>`
- `req.header(name: str) -> Option<str>`
- `req.body: Vec<u8>`

### `NativeResponse`
- `NativeResponse.json(status: u16, body: str) -> NativeResponse`
- `NativeResponse.text(status: u16, body: str) -> NativeResponse`
- `NativeResponse.bytes(status: u16, content_type: str, move body: Vec<u8>) -> NativeResponse`
- `NativeResponse.with_header(move res: NativeResponse, name: str, value: str) -> NativeResponse`

Headers are validated against CRLF/NUL injection and reserved framing headers (`Content-Length`, `Transfer-Encoding`, `Connection`) are owned by the engine.

## Build & `nuxt dev` behavior

- During `nuxt build`, Bloodlet stages `generated_routes.blood` in `.nuxt/bloodlet-native-build/` (keeping `packages/bloodlet/blood/src/` untouched), compiles `.output/server/bloodlet` with `blood build --opt 3 --lto thin`, and emits `.nuxt/types/bloodlet-routes.d.ts` augmenting `nuxt/server`'s `ServerRoutes`.
- During `nuxt dev`, Bloodlet warns if `.blood` routes are present since native `.blood` handlers are compiled into the production binary rather than executed inside Vite's dev server.
- Note that native `.blood` endpoints execute directly inside the Blood reactor before Node.js workers, so JS `server/middleware/*` does not run in front of `.blood` routes.
