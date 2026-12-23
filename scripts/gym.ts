import { mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  buildFixture,
  getFreePort,
  parseBuilders,
  ROOT_DIR,
  runCommand,
  startBuiltServer,
  type BuilderId,
} from './runner.ts'

interface VitestAssertion {
  ancestorTitles: string[]
  title: string
  fullName: string
  status: 'passed' | 'failed' | 'pending' | 'skipped'
  failureMessages?: string[]
}

interface BuilderReport {
  builder: BuilderId
  mode: string
  buildMs: number
  outputMb: number
  coldStartMs: number
  passed: number
  failed: number
  success: boolean
  total: number
  categories: Record<string, { passed: number; total: number }>
  failures: Array<{ category: string; title: string; reason: string }>
}

async function startProxyUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const port = await getFreePort()
  const server = http.createServer((req, res) => {
    if (req.url === '/gzip') {
      const payload = gzipSync(Buffer.from(JSON.stringify({ gzipped: true, ok: true })))
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': String(payload.length),
      })
      res.end(payload)
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'x-upstream-hit': 'true',
    })
    res.end(JSON.stringify({
      proxied: true,
      method: req.method,
      url: req.url,
      customHeader: req.headers['x-proxy-check'] ?? null,
    }))
  })
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

async function runConformanceFor(builder: BuilderId, proxyTargetUrl: string): Promise<BuilderReport> {
  console.log(`\n━━━ Building [${builder}] ━━━`)
  const metrics = await buildFixture(builder, true, { GYM_PROXY_TARGET: proxyTargetUrl })
  console.log(
    `Built [${builder}] in ${(metrics.buildMs / 1000).toFixed(2)}s (${(metrics.outputBytes / 1024 / 1024).toFixed(2)} MB)`,
  )

  const server = await startBuiltServer(builder, builder === 'blood' ? { BLOODLET_METRICS: '1' } : {})
  console.log(`Started [${builder}] (${server.mode}) at ${server.baseUrl} in ${server.coldStartMs.toFixed(0)}ms`)

  try {
    const res = await runCommand(
      'pnpm',
      ['exec', 'vitest', 'run', 'tests/conformance.test.ts', '--reporter=json'],
      {
        env: {
          GYM_BASE_URL: server.baseUrl,
          GYM_BUILDER: builder,
          GYM_PROXY_TARGET: proxyTargetUrl,
        },
        quiet: true,
      },
    )

    const jsonStart = res.stdout.indexOf('{')
    if (jsonStart === -1) {
      throw new Error(`Vitest did not return JSON output:\n${res.stdout}\n${res.stderr}`)
    }
    const parsed = JSON.parse(res.stdout.slice(jsonStart))
    const assertions: VitestAssertion[] = parsed.testResults.flatMap(
      (r: { assertionResults: VitestAssertion[] }) => r.assertionResults,
    )

    const categories: Record<string, { passed: number; total: number }> = {}
    const failures: Array<{ category: string; title: string; reason: string }> = []
    let passed = 0
    let failed = 0

    for (const a of assertions) {
      if (a.status === 'skipped' || a.status === 'pending') continue
      const category = a.ancestorTitles[1] || 'General'
      categories[category] ??= { passed: 0, total: 0 }
      categories[category].total += 1
      if (a.status === 'passed') {
        passed += 1
        categories[category].passed += 1
      } else {
        failed += 1
        const firstLine = (a.failureMessages?.[0] || 'failed').split('\n')[0]
        failures.push({ category, title: a.title, reason: firstLine })
      }
    }

    const success = res.code === 0 && parsed.success === true && failed === 0 && passed > 0
    if (!success && failed === 0) {
      console.error(`[${builder}] Vitest exited ${res.code}, ${passed} tests passed`, res.stderr, parsed.testResults.map((r: { message?: string }) => r.message))
    }
    return {
      success,
      builder,
      mode: server.mode,
      buildMs: metrics.buildMs,
      outputMb: metrics.outputBytes / 1024 / 1024,
      coldStartMs: server.coldStartMs,
      passed,
      failed,
      total: passed + failed,
      categories,
      failures,
    }
  } finally {
    await server.stop()
  }
}

function pad(s: string, len: number) {
  return s.length >= len ? s : s + ' '.repeat(len - s.length)
}

function printScorecard(reports: BuilderReport[]) {
  const allCategories = Array.from(
    new Set(reports.flatMap((r) => Object.keys(r.categories))),
  )

  console.log('\n╔══════════════════════════════════════════════════════════════════════╗')
  console.log('║                    NUXT 5 SERVER GYM — SCORECARD                    ║')
  console.log('╚══════════════════════════════════════════════════════════════════════╝\n')

  const colW = 19
  const catW = 38
  const header = pad('Category', catW) + reports.map((r) => pad(`${r.builder} (${r.mode})`.slice(0, colW - 1), colW)).join('')
  console.log(header)
  console.log('─'.repeat(header.length))

  for (const cat of allCategories) {
    const row =
      pad(cat, catW) +
      reports
        .map((r) => {
          const c = r.categories[cat]
          if (!c) return pad('-', colW)
          const mark = c.passed === c.total ? '✓' : '✗'
          return pad(`${mark} ${c.passed}/${c.total}`, colW)
        })
        .join('')
    console.log(row)
  }

  console.log('─'.repeat(header.length))
  console.log(
    pad('TOTAL', catW) +
      reports.map((r) => pad(`${r.passed}/${r.total}`, colW)).join(''),
  )
  console.log(
    pad('Build time', catW) +
      reports.map((r) => pad(`${(r.buildMs / 1000).toFixed(2)}s`, colW)).join(''),
  )
  console.log(
    pad('Output size', catW) +
      reports.map((r) => pad(`${r.outputMb.toFixed(2)} MB`, colW)).join(''),
  )
  console.log(
    pad('Cold start', catW) +
      reports.map((r) => pad(`${r.coldStartMs.toFixed(0)} ms`, colW)).join(''),
  )

  for (const r of reports) {
    if (r.failures.length > 0) {
      console.log(`\nFailures for [${r.builder}]:`)
      for (const f of r.failures) {
        console.log(`  ✗ [${f.category}] ${f.title}`)
        console.log(`      ${f.reason}`)
      }
    }
  }
}

async function main() {
  const builders = parseBuilders()
  const reports: BuilderReport[] = []
  const upstream = await startProxyUpstream()

  try {
    for (const builder of builders) {
      reports.push(await runConformanceFor(builder, upstream.url))
    }
  } finally {
    await upstream.close()
  }

  printScorecard(reports)

  const resultsDir = join(ROOT_DIR, 'results')
  await mkdir(resultsDir, { recursive: true })
  const outPath = join(resultsDir, 'conformance-latest.json')
  await writeFile(
    outPath,
    JSON.stringify({ timestamp: new Date().toISOString(), reports }, null, 2) + '\n',
  )
  console.log(`\nSaved scorecard to ${outPath}`)
  if (reports.some((report) => !report.success)) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
