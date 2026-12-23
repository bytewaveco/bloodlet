import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

export interface NativeBloodRoute {
  file: string
  pattern: string
  method?: string
}

const BLOOD_METHODS: Record<string, string> = {
  get: 'Get',
  head: 'Head',
  post: 'Post',
  put: 'Put',
  patch: 'Patch',
  delete: 'Delete',
  options: 'Options',
}

async function listBloodFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const out: string[] = []
  async function walk(current: string) {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.blood')) {
        out.push('/' + relative(dir, full).split(sep).join('/'))
      }
    }
  }
  await walk(dir)
  return out.sort()
}

function bloodFileToRoute(relPath: string, prefix: string): { pattern: string; method?: string } {
  let route = relPath.replace(/\.blood$/, '')
  let method: string | undefined

  const lastDot = route.lastIndexOf('.')
  const lastSlash = route.lastIndexOf('/')
  if (lastDot > lastSlash) {
    const maybe = route.slice(lastDot + 1).toLowerCase()
    if (BLOOD_METHODS[maybe]) {
      method = maybe
      route = route.slice(0, lastDot)
    }
  }

  route = route
    .split('/')
    .map((seg) => {
      if (seg.startsWith('[...') && seg.endsWith(']')) {
        const name = seg.slice(4, -1)
        return name ? `**:${name}` : '**'
      }
      if (seg.startsWith('[') && seg.endsWith(']')) {
        return `:${seg.slice(1, -1)}`
      }
      return seg
    })
    .join('/')

  if (route.endsWith('/index')) {
    route = route.slice(0, -'/index'.length) || '/'
  }

  const pattern = prefix ? `${prefix}${route === '/' ? '' : route}` : (route || '/')
  return { pattern, method }
}

function segmentRank(seg: string): number {
  if (seg.startsWith('**')) return 0
  if (seg.startsWith(':')) return 1
  return 2
}

/**
 * Compare two route patterns by true segment specificity:
 * static > :param > ** wildcard, then deeper segment counts first.
 */
export function compareRouteSpecificity(a: string, b: string): number {
  const aSegs = a.split('/').filter(Boolean)
  const bSegs = b.split('/').filter(Boolean)
  const minLen = Math.min(aSegs.length, bSegs.length)
  for (let i = 0; i < minLen; i++) {
    const diff = segmentRank(bSegs[i]) - segmentRank(aSegs[i])
    if (diff !== 0) return diff
  }
  if (bSegs.length !== aSegs.length) return bSegs.length - aSegs.length
  return b.length - a.length
}

function patternOverlapsWildcard(wildPattern: string, otherPattern: string): boolean {
  const wSegs = wildPattern.split('/').filter(Boolean)
  const oSegs = otherPattern.split('/').filter(Boolean)
  for (let i = 0; i < wSegs.length; i++) {
    if (wSegs[i].startsWith('**')) return true
    if (i >= oSegs.length) return false
    if (!wSegs[i].startsWith(':') && wSegs[i] !== oSegs[i]) return false
  }
  return wSegs.length === oSegs.length
}

export function assertNoNativeShadowing(
  nativeRoutes: NativeBloodRoute[],
  tsRoutes: Array<{ route: string; method?: string }>,
): void {
  for (const nr of nativeRoutes) {
    const isWild = nr.pattern.includes('*') || nr.pattern.includes(':')
    if (!isWild) continue
    for (const tr of tsRoutes) {
      if (nr.method && tr.method && nr.method !== tr.method) continue
      if (patternOverlapsWildcard(nr.pattern, tr.route) && compareRouteSpecificity(tr.route, nr.pattern) < 0) {
        throw new Error(
          `[bloodlet] Native .blood route "${nr.pattern}" (${nr.file}) would shadow more specific TypeScript route "${tr.route}". ` +
            `Narrow the .blood route pattern or move "${tr.route}" to .blood.`,
        )
      }
    }
  }
}

export async function scanNativeBloodRoutes(serverDir: string): Promise<NativeBloodRoute[]> {
  const apiDir = resolve(serverDir, 'api')
  const routesDir = resolve(serverDir, 'routes')
  const [apiFiles, routeFiles] = await Promise.all([
    listBloodFiles(apiDir),
    listBloodFiles(routesDir),
  ])

  const routes: NativeBloodRoute[] = []
  for (const rel of apiFiles) {
    const { pattern, method } = bloodFileToRoute(rel, '/api')
    routes.push({ file: resolve(apiDir, rel.slice(1)), pattern, method })
  }
  for (const rel of routeFiles) {
    const { pattern, method } = bloodFileToRoute(rel, '')
    routes.push({ file: resolve(routesDir, rel.slice(1)), pattern, method })
  }

  routes.sort((a, b) => compareRouteSpecificity(a.pattern, b.pattern))
  return routes
}

function escapeBloodStr(s: string): string {
  return JSON.stringify(s).replaceAll('$', () => '$$')
}

// Blood has no imports. Keep user-defined names in a separate namespace per
// file, qualifying only the public API names in code (including string holes).
function routeSource(source: string, index: number): string {
  const code = source.replace(/^(\s*(?:\/\/[^\n]*\n\s*)*)namespace[ \t]+[\w.]+[ \t]*;?/, '$1')
  const token = /\/\/[^\n]*|r(#*)"|"""|b"|"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|[{}.]|\s+|./gy
  const parts = [`namespace bloodlet.route${index}\n`]
  let pos = 0

  function stringLiteral(end: string, interpolate: boolean) {
    while (pos < code.length) {
      if (code.startsWith(end, pos)) {
        parts.push(end)
        pos += end.length
        return
      }
      if (code[pos] === '\\' || (interpolate && code.startsWith('$$', pos))) {
        parts.push(code.slice(pos, pos + 2))
        pos += 2
      } else if (interpolate && code.startsWith('${', pos)) {
        parts.push('${')
        pos += 2
        expression()
      } else {
        parts.push(code[pos++])
      }
    }
  }

  function expression() {
    let depth = 0
    let previous = ''
    while (pos < code.length) {
      token.lastIndex = pos
      const [word, hashes] = token.exec(code)!
      pos = token.lastIndex
      if (previous !== '.' && /^(NativeRequest|NativeResponse|HeaderPair)$/.test(word)) {
        parts.push('bloodlet.')
      }
      parts.push(word)
      if (hashes !== undefined) {
        const delimiter = '"' + hashes
        const end = code.indexOf(delimiter, pos)
        const next = end < 0 ? code.length : end + delimiter.length
        parts.push(code.slice(pos, next))
        pos = next
      } else if (word === '"' || word === '"""' || word === 'b"') {
        stringLiteral(word === '"""' ? word : '"', word !== 'b"')
      } else if (word === '{') depth++
      else if (word === '}' && depth-- === 0) return
      if (!/^\s|^\/\//.test(word)) previous = word
    }
  }

  expression()
  return parts.join('')
}

export async function generateNativeRoutesSource(routes: NativeBloodRoute[]): Promise<string> {
  const sections: string[] = [
    '// Auto-generated by bloodlet from server/api/**/*.blood and server/routes/**/*.blood.',
    '',
  ]

  const dispatchArms: string[] = []

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i]
    const raw = await readFile(r.file, 'utf8')
    sections.push(`// Source: ${r.file}`)
    sections.push(routeSource(raw, i))
    sections.push('')

    let methodCond = 'true'
    if (r.method === 'get') {
      methodCond = '(method == http.Method.Get || method == http.Method.Head)'
    } else if (r.method && BLOOD_METHODS[r.method]) {
      methodCond = `method == http.Method.${BLOOD_METHODS[r.method]}`
    }

    dispatchArms.push(
      [
        `    if ${methodCond} {`,
        `        let params: Map<str, str> = Map.new()`,
        `        if match_native_route(${escapeBloodStr(r.pattern)}, path, mut params) {`,
        `            return Option.Some(bloodlet.route${i}.handle(make_native_request(method, path, query, move params, raw_headers, body)))`,
        `        }`,
        `    }`,
      ].join('\n'),
    )
  }

  sections.push(
    [
      'namespace bloodlet',
      'pub fn dispatch_generated_native_route(',
      '    method: http.Method,',
      '    path: str,',
      '    query: str,',
      '    raw_headers: [u8],',
      '    body: [u8],',
      ') -> Option<NativeResponse> {',
      ...dispatchArms,
      '    Option.None',
      '}',
      '',
    ].join('\n'),
  )

  return sections.join('\n')
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  if (existsSync(path)) {
    const existing = await readFile(path, 'utf8')
    if (existing === content) return
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, 'utf8')
}

async function copyIfChanged(src: string, dst: string): Promise<void> {
  const buf = await readFile(src)
  if (existsSync(dst)) {
    const existing = await readFile(dst)
    if (existing.equals(buf)) return
  }
  await mkdir(dirname(dst), { recursive: true })
  await writeFile(dst, buf)
}

export async function compileNativeBloodBinary(options: {
  bloodPkgDir: string
  stagingDir: string
  outBinary: string
  routes: NativeBloodRoute[]
}): Promise<void> {
  const { bloodPkgDir, stagingDir, outBinary, routes } = options
  const srcDir = join(bloodPkgDir, 'src')
  const stageSrcDir = join(stagingDir, 'src')
  await mkdir(stageSrcDir, { recursive: true })
  await mkdir(dirname(outBinary), { recursive: true })

  await copyIfChanged(join(bloodPkgDir, 'package.blood'), join(stagingDir, 'package.blood'))
  if (existsSync(join(bloodPkgDir, 'package.lock'))) {
    await copyIfChanged(join(bloodPkgDir, 'package.lock'), join(stagingDir, 'package.lock'))
  }

  const baseSrcFiles = await readdir(srcDir)
  for (const name of baseSrcFiles) {
    if (!name.endsWith('.blood') || name === 'generated_routes.blood' || name.endsWith('_tests.blood')) {
      continue
    }
    await copyIfChanged(join(srcDir, name), join(stageSrcDir, name))
  }

  const generated = routes.length
    ? await generateNativeRoutesSource(routes)
    : await readFile(join(srcDir, 'generated_routes.blood'), 'utf8')
  await writeIfChanged(join(stageSrcDir, 'generated_routes.blood'), generated)

  const bloodBin = process.env.BLOOD_CLI_BIN || 'blood'
  const execOptions = { cwd: stagingDir, stdio: 'pipe', encoding: 'utf8' } as const
  let command = 'pkg fetch'
  try {
    execFileSync(bloodBin, ['pkg', 'fetch'], execOptions)
    command = 'build'
    execFileSync(bloodBin, ['build', '--opt', '3', '--lto', 'thin', '-o', outBinary], execOptions)
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      const alternative = routes.length ? '' : ' Or set BLOODLET_SERVER_BIN to a compatible prebuilt binary.'
      throw new Error(`[bloodlet] Cannot find ${bloodBin}. Install Blood 0.0.19 or set BLOOD_CLI_BIN.${alternative}`)
    }
    const detail = [err?.stdout, err?.stderr].filter(Boolean).join('\n').trim()
    throw new Error(
      `[bloodlet] Failed to compile the native server (${routes.length} .blood routes) via \`${bloodBin} ${command}\`:\n${detail || err?.message || err}`,
    )
  }
}

export async function emitNativeRouteTypes(buildDir: string, routes: NativeBloodRoute[]): Promise<string> {
  const outPath = resolve(buildDir, 'types/bloodlet-routes.d.ts')
  await mkdir(dirname(outPath), { recursive: true })

  if (routes.length === 0) {
    await writeIfChanged(outPath, '// No native .blood routes configured.\nexport {}\n')
    return outPath
  }

  const byRoute = new Map<string, Set<string>>()
  for (const r of routes) {
    if (!byRoute.has(r.pattern)) byRoute.set(r.pattern, new Set())
    byRoute.get(r.pattern)!.add(r.method || 'default')
  }

  const lines: string[] = [
    '// Auto-generated by bloodlet for native .blood endpoints.',
    "declare module 'nuxt/server' {",
    '  interface ServerRoutes {',
  ]
  for (const [pattern, methods] of byRoute.entries()) {
    lines.push(`    ${JSON.stringify(pattern)}: {`)
    for (const m of methods) {
      lines.push(`      ${JSON.stringify(m)}: unknown`)
    }
    lines.push('    }')
  }
  lines.push('  }')
  lines.push('}')
  lines.push('export {}')
  lines.push('')

  await writeIfChanged(outPath, lines.join('\n'))
  return outPath
}
