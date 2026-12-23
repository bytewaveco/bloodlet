import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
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
  expectBodySubstr: string
  onlyBuilder?: BuilderId
}

interface ScenarioResult {
  name: string
  requests: number
  errors: number
  non200: number
  invalidBody: number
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
  { name: 'Static (/hello.txt)', path: '/hello.txt', expectBodySubstr: 'hello from nuxt 5 gym' },
  { name: 'JSON API (/api/ping)', path: '/api/ping', expectBodySubstr: '"ok":true' },
  { name: 'Cached API (/api/cached)', path: '/api/cached', expectBodySubstr: '"hits":' },
  { name: 'Dynamic SSR (/)', path: '/', expectBodySubstr: 'Nuxt 5 Gym Home' },
  { name: 'SSR Isolation (/isolation)', path: '/isolation', headers: { 'x-gym-user': 'bench' }, expectBodySubstr: 'bench' },
  { name: 'Native .blood (/api/native-ping)', path: '/api/native-ping', expectBodySubstr: 'bloodlet-native', onlyBuilder: 'blood' },
]

const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY || 20)
const DURATION_MS = Number(process.env.BENCH_DURATION_MS || 2500)
const WARMUP_REQS = Number(process.env.BENCH_WARMUP || 30)
const CLIENT_THREADS = Math.max(1, Number(process.env.BENCH_CLIENTS || 1))

function httpGetVerify(
  port: number,
  path: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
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

const LOAD_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
const http = require('node:http')

const { port, path, headers, concurrency, durationMs, expected } = workerData
const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency * 2 })

function one() {
  const start = performance.now()
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', agent, headers },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('error', reject)
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          ms: performance.now() - start,
          valid: body.includes(expected),
        }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function run() {
  const latencies = []
  let errors = 0
  let non200 = 0
  let invalidBody = 0
  const endAt = performance.now() + durationMs
  const startAt = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < endAt) {
        try {
          const r = await one()
          if (r.status !== 200) non200 += 1
          else if (!r.valid) invalidBody += 1
          else latencies.push(r.ms)
        } catch {
          errors += 1
        }
      }
    }),
  )
  const elapsedSec = (performance.now() - startAt) / 1000
  agent.destroy()
  parentPort.postMessage({ latencies, errors, non200, invalidBody, elapsedSec })
}
run()
`

async function runScenario(port: number, scenario: BenchScenario): Promise<ScenarioResult> {
  // Verify exact status + expected body content before timing
  const check = await httpGetVerify(port, scenario.path, scenario.headers)
  if (check.status !== 200 || !check.body.includes(scenario.expectBodySubstr)) {
    throw new Error(
      `Benchmark sanity check failed for ${scenario.path}: status=${check.status}, body=${check.body.slice(0, 120)}`,
    )
  }

  // Warmup
  const warmAgent = new http.Agent({ keepAlive: true, maxSockets: 8 })
  try {
    for (let i = 0; i < WARMUP_REQS; i++) {
      await new Promise<void>((resolve) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: scenario.path, method: 'GET', agent: warmAgent, headers: scenario.headers },
          (res) => { res.resume(); res.on('end', resolve) },
        )
        req.on('error', () => resolve())
        req.end()
      })
    }
  } finally {
    warmAgent.destroy()
  }

  const threads = Math.min(CLIENT_THREADS, CONCURRENCY)
  const results = await Promise.all(
    Array.from({ length: threads }, (_, index) =>
      new Promise<{ latencies: number[]; errors: number; non200: number; invalidBody: number; elapsedSec: number }>((resolve, reject) => {
        const w = new Worker(LOAD_WORKER_CODE, {
          eval: true,
          workerData: {
            port,
            path: scenario.path,
            headers: scenario.headers,
            expected: scenario.expectBodySubstr,
            concurrency: Math.floor(CONCURRENCY / threads) + Number(index < CONCURRENCY % threads),
            durationMs: DURATION_MS,
          },
        })
        w.once('message', resolve)
        w.once('error', reject)
      }),
    ),
  )

  const latencies: number[] = []
  let errors = 0
  let non200 = 0
  let invalidBody = 0
  let maxElapsed = 0
  for (const r of results) {
    for (let i = 0; i < r.latencies.length; i++) latencies.push(r.latencies[i])
    errors += r.errors
    non200 += r.non200
    invalidBody += r.invalidBody
    if (r.elapsedSec > maxElapsed) maxElapsed = r.elapsedSec
  }
  latencies.sort((a, b) => a - b)

  return {
    name: scenario.name,
    requests: latencies.length,
    errors,
    non200,
    invalidBody,
    rps: latencies.length / (maxElapsed || 1),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  }
}

async function benchBuilder(builder: BuilderId, skipBuild: boolean): Promise<BuilderBenchReport> {
  const outDir = outputDirFor(builder)
  let buildMs: number | null = null

  if (!skipBuild || !existsSync(outDir)) {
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
      console.log(
        `  Benchmarking [${builder}] ${s.name} (clients=${CLIENT_THREADS}, c=${CONCURRENCY}, ${DURATION_MS}ms)...`,
      )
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

function printBenchTable(title: string, reports: BuilderBenchReport[]) {
  console.log(`\n╔══════════════════════════════════════════════════════════════════════════════╗`)
  console.log(`║ ${pad(title, 76)} ║`)
  console.log(`╚══════════════════════════════════════════════════════════════════════════════╝\n`)

  const nameW = 34
  const colW = 24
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
            `${r.rssIdleMb?.toFixed(1) ?? '?'} -> ${r.rssLoadedMb?.toFixed(1) ?? '?'} MB (${r.processCount}p)`,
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
          if (found.invalidBody > 0) warnParts.push(`${found.invalidBody} bad bodies`)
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
  if (![CLIENT_THREADS, CONCURRENCY, DURATION_MS].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('BENCH_CLIENTS, BENCH_CONCURRENCY and BENCH_DURATION_MS must be positive integers')
  }
  const builders = parseBuilders()
  const skipBuild = process.env.BENCH_SKIP_BUILD === '1'
  const interleave = process.env.BENCH_INTERLEAVE !== '0' && builders.length >= 2

  const pass1: BuilderBenchReport[] = []
  for (const builder of builders) {
    pass1.push(await benchBuilder(builder, skipBuild))
  }
  printBenchTable(
    `BENCHMARK PASS 1 (${builders.join(' -> ')}, clients=${CLIENT_THREADS}, c=${CONCURRENCY})`,
    pass1,
  )

  let pass2: BuilderBenchReport[] = []
  if (interleave) {
    const reversed = [...builders].reverse()
    for (const builder of reversed) {
      pass2.push(await benchBuilder(builder, true))
    }
    printBenchTable(
      `BENCHMARK PASS 2 (${reversed.join(' -> ')}, clients=${CLIENT_THREADS}, c=${CONCURRENCY})`,
      pass2,
    )
  }

  const resultsDir = join(ROOT_DIR, 'results')
  await mkdir(resultsDir, { recursive: true })
  const outPath = join(resultsDir, 'bench-latest.json')
  await writeFile(
    outPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        clientThreads: CLIENT_THREADS,
        concurrency: CONCURRENCY,
        durationMs: DURATION_MS,
        pass1,
        pass2,
      },
      null,
      2,
    ) + '\n',
  )
  console.log(`\nSaved benchmark snapshot to ${outPath}`)
  if ([...pass1, ...pass2].some(r => r.scenarios.some(s => s.errors || s.non200 || s.invalidBody || !s.requests))) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
