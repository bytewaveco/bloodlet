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
  return JSON.stringify(s).replace(/\$\{/g, '\\${')
}

function rewriteRouteSource(rawSource: string, index: number, filePath: string): string {
  // Strip optional namespace header
  const stripped = rawSource.replace(/^\s*namespace\s+[A-Za-z0-9_.]+\s*\n/m, '')

  // Find `fn handle(` only outside `//` line comments
  const lines = stripped.split('\n')
  let foundHandle = false
  const helperNames: string[] = []

  for (const line of lines) {
    const codePart = line.replace(/\/\/.*$/, '')
    const helperMatch = codePart.match(/^\s*(?:pub\s+|priv\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
    if (helperMatch) {
      if (helperMatch[1] === 'handle') {
        foundHandle = true
      } else {
        helperNames.push(helperMatch[1])
      }
    }
  }

  if (!foundHandle) {
    throw new Error(
      `[bloodlet] Native route ${filePath} must define \`pub fn handle(req: NativeRequest) -> NativeResponse\``,
    )
  }

  // Rewrite `handle` and isolate any file-local helper functions with `_r${index}_` prefix
  const rewrittenLines = lines.map((line) => {
    const commentIdx = line.indexOf('//')
    let code = commentIdx === -1 ? line : line.slice(0, commentIdx)
    const comment = commentIdx === -1 ? '' : line.slice(commentIdx)

    code = code.replace(
      /^(\s*)(?:pub\s+|priv\s+)?fn\s+handle\s*\(/,
      `$1priv fn bloodlet_native_route_${index}(`,
    )
    for (const h of helperNames) {
      code = code.replace(
        new RegExp(`\\b${h}\\b`, 'g'),
        `bloodlet_r${index}_${h}`,
      )
    }
    return code + comment
  })

  return rewrittenLines.join('\n')
}

export async function generateNativeRoutesSource(routes: NativeBloodRoute[]): Promise<string> {
  const sections: string[] = [
    'namespace bloodlet',
    '',
    '// Auto-generated by bloodlet from server/api/**/*.blood and server/routes/**/*.blood.',
    '',
  ]

  const dispatchArms: string[] = []

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i]
    const raw = await readFile(r.file, 'utf8')
    sections.push(`// Source: ${r.file}`)
    sections.push(rewriteRouteSource(raw, i, r.file).trim())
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
        `            return Option.Some(bloodlet_native_route_${i}(make_native_request(method, path, query, move params, raw_headers, body)))`,
        `        }`,
        `    }`,
      ].join('\n'),
    )
  }

  sections.push(
    [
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

  const generated = await generateNativeRoutesSource(routes)
  await writeIfChanged(join(stageSrcDir, 'generated_routes.blood'), generated)

  const bloodBin = process.env.BLOOD_CLI_BIN || 'blood'
  try {
    execFileSync(bloodBin, ['build', '--opt', '3', '--lto', 'thin', '-o', outBinary], {
      cwd: stagingDir,
      stdio: 'pipe',
      encoding: 'utf8',
    })
  } catch (err: any) {
    const detail = [err?.stdout, err?.stderr].filter(Boolean).join('\n').trim()
    throw new Error(
      `[bloodlet] Failed to compile ${routes.length} native .blood route(s) via \`${bloodBin} build\`:\n${detail || err?.message || err}`,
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
