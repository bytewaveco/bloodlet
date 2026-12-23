import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'
import {
  buildFixture,
  dirSizeBytes,
  getProcessTreeRssMb,
  outputDirFor,
  parseBuilders,
  ROOT_DIR,
  startBuiltServer,
  type BuilderId,
  type ProcessRssMb,
} from './runner.ts'

interface BenchScenario {
  name: string
  path: string
  headers?: Record<string, string>
  onlyBuilder?: BuilderId
}

interface ScenarioResult {
  name: string
  requests: number
  errors: number
  non200: number
  rps: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
}

interface BuilderBenchReport {
  builder: BuilderId
  mode: string
  buildMs: number | null
  outputMb: number
  coldStartMs: number
  rssIdleMb: number | null
  rssLoadedMb: number | null
  rssSelfIdleMb: number | null
  rssSelfLoadedMb: number | null
  processCount: number
  scenarios: ScenarioResult[]
}

const SCENARIOS: BenchScenario[] = [
  { name: 'Static (/hello.txt)', path: '/hello.txt' },
  { name: 'JSON API (/api/ping)', path: '/api/ping' },
  { name: 'Cached API (/api/cached)', path: '/api/cached' },
  { name: 'Dynamic SSR (/)', path: '/' },
  { name: 'SSR Isolation (/isolation)', path: '/isolation', headers: { 'x-gym-user': 'bench' } },
  { name: 'Native .blood (/api/native-ping)', path: '/api/native-ping', onlyBuilder: 'blood' },
]

const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY || 20)
const DURATION_MS = Number(process.env.BENCH_DURATION_MS || 2500)
const WARMUP_REQS = Number(process.env.BENCH_WARMUP || 30)

function httpGet(
  agent: http.Agent,
  port: number,
  path: string,
  headers?: Record<string, string>,
): Promise<{ status: number; ms: number }> {
  const start = performance.now()
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        agent,
        headers,
      },
      (res) => {
        res.on('data', () => {})
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            ms: performance.now() - start,
          })
        })
      },
    )
    req.on('error', rejectReq)
    req.end()
  })
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

async function runScenario(port: number, scenario: BenchScenario): Promise<ScenarioResult> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY * 2 })

  try {
    // Warmup
    for (let i = 0; i < WARMUP_REQS; i++) {
      await httpGet(agent, port, scenario.path, scenario.headers).catch(() => {})
    }

    const latencies: number[] = []
    let errors = 0
    let non200 = 0
    const endAt = performance.now() + DURATION_MS
    const startAt = performance.now()

    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (performance.now() < endAt) {
          try {
            const r = await httpGet(agent, port, scenario.path, scenario.headers)
            latencies.push(r.ms)
            if (r.status !== 200) non200 += 1
          } catch {
            errors += 1
          }
        }
      }),
    )

    const elapsedSec = (performance.now() - startAt) / 1000
    latencies.sort((a, b) => a - b)

    return {
      name: scenario.name,
      requests: latencies.length,
      errors,
      non200,
      rps: latencies.length / elapsedSec,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      p99Ms: percentile(latencies, 99),
    }
  } finally {
    agent.destroy()
  }
}

async function benchBuilder(builder: BuilderId): Promise<BuilderBenchReport> {
  const outDir = outputDirFor(builder)
  let buildMs: number | null = null

  if (process.env.BENCH_SKIP_BUILD !== '1' || !existsSync(outDir)) {
    console.log(`\n━━━ Building [${builder}] ━━━`)
    const m = await buildFixture(builder, true)
    buildMs = m.buildMs
  }

  const outputBytes = await dirSizeBytes(outDir)
  const server = await startBuiltServer(builder)
  const rssIdle: ProcessRssMb | null = await getProcessTreeRssMb(server.pid)

  try {
    const scenarios: ScenarioResult[] = []
    for (const s of SCENARIOS) {
      if (s.onlyBuilder && s.onlyBuilder !== builder) continue
      console.log(`  Benchmarking [${builder}] ${s.name} (c=${CONCURRENCY}, ${DURATION_MS}ms)...`)
      scenarios.push(await runScenario(server.port, s))
    }
    const rssLoaded: ProcessRssMb | null = await getProcessTreeRssMb(server.pid)

    return {
      builder,
      mode: server.mode,
      buildMs,
      outputMb: outputBytes / 1024 / 1024,
      coldStartMs: server.coldStartMs,
      rssIdleMb: rssIdle?.treeMb ?? null,
      rssLoadedMb: rssLoaded?.treeMb ?? null,
      rssSelfIdleMb: rssIdle?.selfMb ?? null,
      rssSelfLoadedMb: rssLoaded?.selfMb ?? null,
      processCount: rssLoaded?.processCount ?? rssIdle?.processCount ?? 1,
      scenarios,
    }
  } finally {
    await server.stop()
  }
}

function pad(s: string, len: number) {
  return s.length >= len ? s : s + ' '.repeat(len - s.length)
}

function printBenchTable(reports: BuilderBenchReport[]) {
  console.log('\n╔══════════════════════════════════════════════════════════════════════════════╗')
  console.log('║                    NUXT 5 SERVER GYM — BENCHMARK REPORT                     ║')
  console.log('╚══════════════════════════════════════════════════════════════════════════════╝\n')

  const nameW = 34
  const colW = 22
  const header =
    pad('Metric / Scenario', nameW) +
    reports.map((r) => pad(`${r.builder} (${r.mode})`.slice(0, colW - 1), colW)).join('')
  console.log(header)
  console.log('─'.repeat(header.length))

  console.log(
    pad('Build time', nameW) +
      reports
        .map((r) => pad(r.buildMs != null ? `${(r.buildMs / 1000).toFixed(2)}s` : 'reused', colW))
        .join(''),
  )
  console.log(
    pad('Output size', nameW) +
      reports.map((r) => pad(`${r.outputMb.toFixed(2)} MB`, colW)).join(''),
  )
  console.log(
    pad('Cold start', nameW) +
      reports.map((r) => pad(`${r.coldStartMs.toFixed(0)} ms`, colW)).join(''),
  )
  console.log(
    pad('RSS tree (idle->load)', nameW) +
      reports
        .map((r) =>
          pad(
            `${r.rssIdleMb?.toFixed(1) ?? '?'} -> ${r.rssLoadedMb?.toFixed(1) ?? '?'} MB`,
            colW,
          ),
        )
        .join(''),
  )
  console.log(
    pad('RSS self (idle->load)', nameW) +
      reports
        .map((r) =>
          pad(
            `${r.rssSelfIdleMb?.toFixed(1) ?? '?'} -> ${r.rssSelfLoadedMb?.toFixed(1) ?? '?'} MB`,
            colW,
          ),
        )
        .join(''),
  )
  console.log('─'.repeat(header.length))

  for (const s of SCENARIOS) {
    const row =
      pad(s.name, nameW) +
      reports
        .map((r) => {
          const found = r.scenarios.find((x) => x.name === s.name)
          if (!found) return pad('-', colW)
          const warnParts: string[] = []
          if (found.non200 > 0) warnParts.push(`${found.non200}!`)
          if (found.errors > 0) warnParts.push(`${found.errors}err`)
          const warn = warnParts.length > 0 ? ` [${warnParts.join(',')}]` : ''
          return pad(
            `${Math.round(found.rps)} r/s p95:${found.p95Ms.toFixed(1)}ms${warn}`,
            colW,
          )
        })
        .join('')
    console.log(row)
  }
}

async function main() {
  const builders = parseBuilders(['nitro', 'vite', 'blood'])
  const reports: BuilderBenchReport[] = []

  for (const builder of builders) {
    reports.push(await benchBuilder(builder))
  }

  printBenchTable(reports)

  const resultsDir = join(ROOT_DIR, 'results')
  await mkdir(resultsDir, { recursive: true })
  const outPath = join(resultsDir, 'bench-latest.json')
  await writeFile(
    outPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        concurrency: CONCURRENCY,
        durationMs: DURATION_MS,
        reports,
      },
      null,
      2,
    ) + '\n',
  )
  console.log(`\nSaved benchmark snapshot to ${outPath}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
