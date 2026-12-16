/**
 * Local smoke test for the host half, without a running Harness:
 *   node scripts/smoke.mjs
 * Starts the vendored gateway on a scratch port behind a throwaway CONNECT
 * proxy, calls the registered tool, then disposes the plugin. Not shipped in
 * the bundle's `files`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenproxy-plugin-smoke-'))

// A minimal HTTP CONNECT proxy that records every host a client tunnels to, so
// the test can prove the gateway's outbound traffic really goes through it.
const seen = []
const proxy = http.createServer()
proxy.on('connect', (req, socket) => {
  seen.push(req.url)
  const [host, port] = String(req.url).split(':')
  const upstream = net.connect(Number(port), host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`

const config = {
  host: '127.0.0.1',
  port: 45997,
  autoStart: false,
  runtime: 'auto',
  dataDir: dir,
  tunnelProxy: proxyUrl,
  upstream: '',
}

let tool = null
const disposers = []
const ctx = {
  effect(fn) {
    disposers.push(fn())
  },
  tools: {
    register(def) {
      tool = def
    },
  },
}

apply(ctx, config)
assert.ok(tool, 'the plugin registered its tool')

const call = async (args) => {
  const out = await tool.execute(args, {})
  console.log(`\n[${args.action}] ok=${out.ok}\n${out.summary}`)
  return out
}

try {
  const started = await call({ action: 'start' })
  assert.equal(started.ok, true, 'start succeeded')
  assert.match(started.summary, /through tunnel/, 'the gateway was told to use the tunnel')

  const health = await fetch('http://127.0.0.1:45997/health').then((r) => r.json())
  assert.ok(health.upstream, 'the gateway answers /health')

  const status = await call({ action: 'status' })
  assert.equal(status.ok, true, 'status succeeded')
  assert.match(status.summary, new RegExp(proxyUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'status reports the tunnel')

  const models = await call({ action: 'models' })
  assert.equal(models.ok, true, 'models succeeded through the tunnel')
  assert.ok(seen.some((host) => host.includes('opencode.ai')), `the gateway tunneled to opencode.ai (saw ${seen.join(', ') || 'nothing'})`)

  const logs = await call({ action: 'logs', lines: 3 })
  assert.equal(logs.ok, true, 'logs succeeded')

  const stopped = await call({ action: 'stop' })
  assert.equal(stopped.ok, true, 'stop succeeded')
  const down = await fetch('http://127.0.0.1:45997/health').then(
    () => false,
    () => true,
  )
  assert.equal(down, true, 'the gateway stopped listening')
  console.log('\nSMOKE OK')
} finally {
  for (const dispose of disposers) await dispose()
  proxy.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
