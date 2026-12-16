/**
 * Runs the zen-proxy gateway beside the Harness and exposes it as one
 * `zenproxy` tool.
 *
 * zen-proxy (vendored under vendor/zen-proxy, MIT) is the local
 * OpenAI/Anthropic-compatible bridge to the opencode Zen free tier. This
 * plugin owns its lifecycle: it starts the proxy on activation (unless it is
 * already running), stops it when the plugin unloads, keeps its output in a
 * bounded ring buffer, and gives the model a console for its status, models,
 * config and logs. The model route itself is a normal provider in
 * `llm-pi-ai` pointing at `http://127.0.0.1:<port>/v1`; this plugin does not
 * register one.
 *
 * @module @local/zenproxy
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name. */
export const name = 'zenproxy'
/** Services used by the tool. */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const VENDOR = path.join(HERE, 'vendor', 'zen-proxy')
const ENTRY = path.join(VENDOR, 'zen-proxy.mjs')
const TUNNEL_PRELOAD = path.join(HERE, 'tunnel.mjs')
const LOG_LIMIT = 400
const START_TIMEOUT_MS = 20_000
const TEST_TIMEOUT_MS = 120_000

/** Plugin configuration, editable in the Plugins settings page. */
export const Config = z.object({
  host: z.string().default('127.0.0.1').description('Address the gateway binds to.'),
  port: z.natural().default(8787).description('Port the gateway listens on. A provider route in llm-pi-ai has to point at the same port.'),
  autoStart: z.boolean().default(true).description('Start the gateway when this plugin activates.'),
  runtime: z.string().default('auto').description('auto prefers bun (the free tier refuses Node\'s TLS stack), then node. Or pin "bun" / "node".'),
  dataDir: z.string().default('').description('Directory for zen-proxy.json and the gateway log. Empty = <profile>/zenproxy when the host exposes DSH_PROFILE_DIR, otherwise ~/.dsh/zenproxy.'),
  tunnelProxy: z.string().default('').description('HTTP proxy for the gateway\'s outbound traffic, e.g. the aether tunnel. Empty = take HTTPS_PROXY/HTTP_PROXY from the environment, "off" = never proxy. Only used when the runtime is bun.'),
  upstream: z.string().default('').description('Override the OpenCode gateway base URL (defaults to the proxy\'s own).'),
})

const text = (t) => [{ type: 'text', text: t }]
const trimSlash = (s) => String(s ?? '').replace(/\/+$/, '')

function resolveDataDir(config) {
  if (config.dataDir) return path.resolve(config.dataDir)
  const profile = process.env.DSH_PROFILE_DIR
  return profile ? path.join(profile, 'zenproxy') : path.join(os.homedir(), '.dsh', 'zenproxy')
}

function waitFor(predicate, timeoutMs, stepMs = 250) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const tick = async () => {
      if (await predicate()) return resolve(true)
      if (Date.now() >= deadline) return resolve(false)
      setTimeout(tick, stepMs)
    }
    tick()
  })
}

/** The configured tunnel proxy, normalised to a URL, or '' for direct. */
function tunnelUrl(config) {
  const raw = String(config.tunnelProxy ?? '').trim()
  if (/^(off|none|direct)$/i.test(raw)) return ''
  const candidate = String(
    raw || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '',
  ).trim()
  if (!candidate) return ''
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ? candidate : `http://${candidate}`
  return url.replace(/\/+$/, '')
}

/** Whether something accepts TCP connections at a proxy URL. */
function reachable(url, timeoutMs = 800) {
  return new Promise((resolve) => {
    let target
    try {
      target = new URL(url)
    } catch {
      return resolve(false)
    }
    const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80)
    const socket = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ''), port })
    const done = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export function apply(ctx, config) {
  const dataDir = resolveDataDir(config)
  const bind = config.host === '0.0.0.0' || config.host === '::' || config.host === '[::]' ? '127.0.0.1' : config.host
  const base = `http://${bind}:${config.port}`
  const state = { child: null, attached: false, startedAt: 0, runtime: '', tunnel: '', logs: [], exit: null, starting: null }

  const logFile = path.join(dataDir, 'zen-proxy.log')
  const note = (line) => {
    const entry = `${new Date().toISOString()} ${line}`
    state.logs.push(entry)
    if (state.logs.length > LOG_LIMIT) state.logs.shift()
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.appendFileSync(logFile, entry + '\n')
    } catch {}
  }

  // The gateway's own admin API is closed once it has a proxy key, and the key
  // lives only in its 0600 config (or an env var the operator set).
  const proxyKey = () => {
    if (process.env.ZENPROXY_PROXY_KEY) return process.env.ZENPROXY_PROXY_KEY.trim()
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'zen-proxy.json'), 'utf8'))
      return typeof raw?.proxyKey === 'string' ? raw.proxyKey.trim() : ''
    } catch {
      return ''
    }
  }
  const authHeaders = () => {
    const key = proxyKey()
    return key ? { authorization: `Bearer ${key}` } : { authorization: 'Bearer public' }
  }

  async function health(timeoutMs = 1500) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(timeoutMs) })
      return await res.json()
    } catch {
      return null
    }
  }

  function pickRuntime() {
    if (config.runtime === 'bun' || config.runtime === 'node') return config.runtime
    const probe = spawnSync('bun', ['--version'], { encoding: 'utf8' })
    return probe.status === 0 ? 'bun' : 'node'
  }

  async function start() {
    if (state.starting) return state.starting
    state.starting = (async () => {
      if (await health()) {
        if (!state.child) state.attached = true
        state.startedAt ||= Date.now()
        return 'the gateway is already running'
      }
      if (state.child && state.child.exitCode === null) return 'the gateway is starting'
      if (!fs.existsSync(ENTRY)) throw new Error(`vendored zen-proxy is missing at ${ENTRY}`)
      fs.mkdirSync(dataDir, { recursive: true })
      const runtime = pickRuntime()
      const bin = runtime === 'bun' ? 'bun' : process.execPath
      // Bun's fetch ignores the proxy environment variables, so when a tunnel is
      // wanted the proxy rides in through a preload that adds it per call.
      let tunnel = ''
      if (runtime === 'bun') {
        const wanted = tunnelUrl(config)
        if (wanted) tunnel = (await reachable(wanted)) ? wanted : ''
        if (wanted && !tunnel) note(`tunnel proxy ${wanted} is not reachable; the gateway starts direct`)
      } else if (tunnelUrl(config)) {
        note('a tunnel proxy is configured, but it only applies to the bun runtime')
      }
      state.tunnel = tunnel
      const env = {
        ...process.env,
        HOST: config.host,
        PORT: String(config.port),
        ZEN_PROXY_CONFIG: path.join(dataDir, 'zen-proxy.json'),
      }
      if (tunnel) env.ZENPROXY_TUNNEL_PROXY = tunnel
      else delete env.ZENPROXY_TUNNEL_PROXY
      if (config.upstream) env.ZEN_URL = config.upstream
      const args = tunnel ? ['--preload', TUNNEL_PRELOAD, ENTRY] : [ENTRY]
      const child = spawn(bin, args, { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
      state.child = child
      state.runtime = runtime
      state.exit = null
      state.startedAt = Date.now()
      state.attached = false
      const onData = (buf) => {
        for (const line of String(buf).split(/\r?\n/)) if (line.trim()) note(line)
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.on('error', (err) => {
        state.exit = { error: err.message }
        note(`failed to spawn ${bin}: ${err.message}`)
      })
      child.on('exit', (code, signal) => {
        state.exit = { code, signal, at: Date.now() }
        note(`gateway exited (code ${code}, signal ${signal ?? 'none'})`)
        if (state.child === child) state.child = null
      })
      note(`started zen-proxy with ${runtime}${tunnel ? ` through tunnel ${tunnel}` : ''} on ${base} (pid ${child.pid}, data ${dataDir})`)
      const up = await waitFor(() => health(1000), START_TIMEOUT_MS)
      if (!up) throw new Error(`the gateway did not answer /health within ${START_TIMEOUT_MS / 1000}s; see the log at ${logFile}`)
      return `started zen-proxy (${runtime}) on ${base}${tunnel ? ` through tunnel ${tunnel}` : ''}`
    })()
    try {
      return await state.starting
    } finally {
      state.starting = null
    }
  }

  async function stop() {
    const child = state.child
    state.attached = false
    if (!child || child.exitCode !== null) {
      state.child = null
      return 'the gateway is not running under this plugin'
    }
    child.kill('SIGTERM')
    const gone = await waitFor(() => child.exitCode !== null, 5000)
    if (!gone) child.kill('SIGKILL')
    state.child = null
    state.tunnel = ''
    return 'stopped the gateway'
  }

  async function request(method, route, { body, timeoutMs = 15_000 } = {}) {
    const headers = { ...authHeaders() }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`${base}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw = await res.text()
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = { raw }
    }
    return { ok: res.ok, status: res.status, body: parsed }
  }

  const notRunning = () => `the gateway is not answering at ${base} yet. Call zenproxy with action "start" first, or check the log at ${logFile}.`

  function describeStatus(status, h) {
    const auth = status?.auth ?? {}
    const requests = status?.requests ?? {}
    const sync = status?.sync ?? {}
    const owner = state.child ? `owned process, pid ${state.child.pid}, ${state.runtime}` : state.attached ? 'external process' : 'not managed by this plugin'
    const lines = [
      `gateway ${base}: ${h ? 'up' : 'down'} (${owner})`,
      `auth: ${auth.mode ?? 'unknown'}${auth.zenKeys ? `, ${auth.zenKeys} zen key(s)` : ''}${auth.proxyKey ? ', proxy key required' : ''}`,
      `requests: ${requests.total ?? 0} total, ${requests.errors ?? 0} errors, ${requests.last5m ?? 0} in the last 5 min`,
    ]
    if (status) {
      lines.push(`models: ${sync.working?.length ?? 0} working, ${sync.rateLimited?.length ?? 0} rate-limited, ${sync.gated?.length ?? 0} gate-blocked, ${sync.dead?.length ?? 0} dead`)
      lines.push(`default model: ${status.effectiveDefault || status.defaultModel || '(auto)'}`)
      if (sync.at) lines.push(`last sync: ${new Date(sync.at).toISOString()} (${sync.ok ? 'ok' : sync.error || 'failed'})`)
    }
    if (state.startedAt) lines.push(`running for ${Math.round((Date.now() - state.startedAt) / 1000)}s`)
    if (state.child) lines.push(`tunnel: ${state.tunnel || 'direct (no proxy)'}`)
    lines.push(`data dir: ${dataDir}`)
    return lines.join('\n')
  }

  async function run(args, exec) {
    const action = args.action
    if (action === 'start') return { ok: true, summary: await start() }
    if (action === 'stop') return { ok: true, summary: await stop() }
    if (action === 'restart') {
      await stop()
      return { ok: true, summary: await start() }
    }
    const h = await health()
    if (action === 'status') {
      if (!h) return { ok: false, summary: describeStatus(null, null) }
      const status = await request('GET', '/api/status').then((r) => (r.ok ? r.body : null)).catch(() => null)
      return { ok: true, summary: describeStatus(status, h) }
    }
    if (!h) return { ok: false, summary: notRunning() }
    if (action === 'models') {
      const r = await request('GET', '/v1/models')
      const ids = (r.body?.data ?? []).map((m) => m?.id).filter(Boolean)
      return { ok: r.ok, summary: ids.length ? `${ids.length} model(s):\n${ids.join('\n')}` : `no models served (${r.status})` }
    }
    if (action === 'config') {
      if (args.patch && typeof args.patch === 'object') {
        const r = await request('PUT', '/api/config', { body: args.patch })
        return { ok: r.ok, summary: r.ok ? `saved: ${Object.keys(args.patch).join(', ')}` : `save failed (${r.status}): ${JSON.stringify(r.body).slice(0, 300)}` }
      }
      const r = await request('GET', '/api/config')
      return { ok: r.ok, summary: r.ok ? JSON.stringify(r.body?.config ?? r.body, null, 1) : `config read failed (${r.status})` }
    }
    if (action === 'logs') {
      const limit = Math.min(Math.max(Number(args.lines) || 100, 1), LOG_LIMIT)
      const r = await request('GET', `/api/logs?n=${limit}`)
      const lines = (r.body?.logs ?? []).map((l) => (typeof l === 'string' ? l : l?.msg ?? JSON.stringify(l)))
      return { ok: r.ok, summary: lines.length ? lines.join('\n') : 'the gateway log is empty' }
    }
    if (action === 'test') {
      const model = args.model || (await request('GET', '/api/status').then((r) => r.body?.effectiveDefault).catch(() => '')) || ''
      if (!model) return { ok: false, summary: 'no model given and the gateway has no effective default' }
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS)
      exec?.signal?.addEventListener('abort', () => controller.abort(), { once: true })
      try {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ model, stream: false, max_tokens: 64, messages: [{ role: 'user', content: 'Reply with exactly: OK' }] }),
          signal: controller.signal,
        })
        const body = await res.text()
        let parsed
        try {
          parsed = JSON.parse(body)
        } catch {
          parsed = { raw: body }
        }
        const ms = Date.now() - started
        const answer = parsed?.choices?.[0]?.message?.content ?? ''
        const err = parsed?.error?.message ?? parsed?.error ?? parsed?.raw ?? ''
        return {
          ok: res.ok,
          summary: res.ok ? `${model}: answered in ${ms}ms${answer ? `\nanswer: ${String(answer).slice(0, 200)}` : ''}` : `${model}: failed in ${ms}ms with ${res.status}: ${String(err).slice(0, 300)}`,
        }
      } catch (err) {
        return { ok: false, summary: `${model}: no answer after ${Date.now() - started}ms (${err?.name === 'AbortError' ? 'timed out' : err?.message ?? err})` }
      } finally {
        clearTimeout(timer)
      }
    }
    return { ok: false, summary: `unknown action "${String(action)}"` }
  }

  ctx.effect(() => {
    if (config.autoStart) {
      start().catch((err) => note(`auto-start failed: ${err?.message ?? err}`))
    }
    return () => {
      stop().catch((err) => note(`stop failed: ${err?.message ?? err}`))
    }
  })

  ctx.tools.register({
    name: 'zenproxy',
    description:
      'Console for the local zen-proxy gateway (the OpenAI/Anthropic-compatible bridge to the opencode free tier). Actions: status, models, test, config, logs, start, stop, restart.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'models', 'test', 'config', 'logs', 'start', 'stop', 'restart'], description: 'What to do with the gateway.' },
        model: { type: 'string', description: 'For test: the model id to probe. Omit to use the gateway default.' },
        patch: { type: 'object', description: 'For config: settings to write (merged into the stored config). Omit to read.' },
        lines: { type: 'number', description: 'For logs: how many recent log lines to return (default 100, max 400).' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' }, summary: { type: 'string' } },
        required: ['ok', 'summary'],
      },
      render: (_args, value) => text(value.summary),
    },
    async execute(args, exec) {
      try {
        return await run(args, exec)
      } catch (err) {
        return { ok: false, summary: `zenproxy ${args.action} failed: ${err?.message ?? err}` }
      }
    },
  })

  note(`zenproxy loaded: gateway ${base}, data ${dataDir}`)
}
