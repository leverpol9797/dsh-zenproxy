/**
 * Preload for the bundled gateway: route its outbound fetch through an HTTP
 * proxy (the aether tunnel exports HTTP(S)_PROXY in this process tree, and Bun's
 * fetch ignores those variables, so the proxy has to be passed per call).
 *
 * Loaded with `bun --preload` only when the plugin resolved a reachable proxy;
 * `ZENPROXY_TUNNEL_PROXY` carries it. Local addresses (and NO_PROXY entries)
 * are never proxied, so the gateway's own admin calls stay on loopback.
 */
const proxy = process.env.ZENPROXY_TUNNEL_PROXY
if (proxy) {
  const original = globalThis.fetch
  const noProxy = String(process.env.NO_PROXY ?? process.env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  const hostOf = (input) => {
    try {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url)
      return url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    } catch {
      return ''
    }
  }
  const bypass = (host) => {
    if (!host) return true
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || host.startsWith('127.')) return true
    return noProxy.some((entry) => {
      const suffix = entry.replace(/^\*?\./, '')
      return suffix === '*' || host === suffix || host.endsWith(`.${suffix}`)
    })
  }
  globalThis.fetch = (input, init) => (bypass(hostOf(input)) ? original(input, init) : original(input, { ...init, proxy }))
}
