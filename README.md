# dsh-zenproxy

A [DeepSeek Harness](https://github.com/deepseek-ai) bundle plugin that runs the
[zen-proxy](https://github.com/leverpol9797/zenproxy) gateway beside the Harness
and exposes it as one `zenproxy` tool.

zen-proxy is the zero-dependency, OpenAI/Anthropic-compatible bridge to
opencode's Zen free tier (and to BYOK Zen keys). This plugin makes it part of the
Harness: it starts and stops the process, keeps its log, serves its console to the
model, can route its traffic through a local tunnel, and lets the model routes in
`llm-pi-ai` point at it.

## Highlights

- **Supervised gateway** - starts zen-proxy on activation (unless one already
  answers), stops what it started on unload, no orphan processes.
- **One tool, `zenproxy`** - status, models, a live model test, config read/write,
  logs and lifecycle from inside a session.
- **Tunnel-aware** - when the environment exports an HTTP proxy (for example the
  aether plugin's HTTP CONNECT tunnel), the gateway's outbound traffic goes
  through it.
- **Tool bridging** - the free-tier gate is satisfied with opencode's own
  manifest while the caller's tools stay declared, so a model sees DSH's tools as
  real bindings (within the free tier's limits, see below).
- **Self-contained** - zen-proxy is vendored under `vendor/zen-proxy`, so there is
  no npm install and no separate checkout.

## Requirements

- A DeepSeek Harness profile with the `tools` service (every standard profile
  has it).
- [Bun](https://bun.sh) for anonymous free-tier access; the gateway can also run
  under Node, but the gateway refuses Node's TLS stack for the anonymous tier
  (a BYOK Zen key works on Node too).

## Install

From a DSH session with the plugin manager available:

```
plugin_manager install_bundle {"target": "/absolute/path/to/dsh-zenproxy"}
```

or copy the directory to the machine and use **Plugins → Add plugin** in the
Harness UI. The bundle registers one row (`zenproxy`) and it is enabled as soon
as it is installed.

## The `zenproxy` tool

| action | result |
|---|---|
| `status` | gateway health, owner process, auth mode, request counters, model health, effective default model, last sync, tunnel |
| `models` | every model id the gateway currently serves |
| `test` | sends a tiny completion to one model and reports status, latency and answer or upstream error |
| `config` | reads the sanitized settings (keys masked), or writes a JSON patch when `patch` is given |
| `logs` | the gateway's recent log lines (`lines`, default 100) |
| `start` / `stop` / `restart` | gateway lifecycle |

`restart` is also the first remedy when the gateway starts answering every
request with a free-limit refusal: the anonymous identity pool is re-minted.

## Configuration

The row config in `cordis.patch.yml` (also editable under **Plugins → zenproxy**
in the Harness settings):

| key | default | meaning |
|---|---|---|
| `host` | `127.0.0.1` | bind address |
| `port` | `8787` | listen port; keep provider routes pointing here |
| `autoStart` | `true` | start the gateway when the plugin activates |
| `runtime` | `auto` | `auto` prefers bun, then node; or pin `bun` / `node` |
| `dataDir` | `""` | config and log directory; empty = `<profile>/zenproxy`, or `~/.dsh/zenproxy` when the host does not expose `DSH_PROFILE_DIR` |
| `tunnelProxy` | `""` | HTTP proxy for the gateway's outbound traffic. Empty = use `HTTPS_PROXY`/`HTTP_PROXY` from the environment, `off` = never proxy. Only used with the bun runtime |
| `upstream` | `""` | override the OpenCode gateway base URL |

The gateway's own settings (models, keys, rate limit, tool budgets, …) live in
`zen-proxy.json` in the data directory and are editable through the `config`
action or the gateway dashboard at `http://127.0.0.1:8787/`.

## Going through a tunnel

When the Harness runs with a tunnel (for example the aether plugin exports its
HTTP CONNECT proxy as `HTTP_PROXY`/`HTTPS_PROXY`), the gateway's outbound traffic
is routed through it automatically: Bun's fetch ignores those environment
variables, so the plugin spawns the gateway with a small preload (`tunnel.mjs`)
that passes the proxy on every non-local call. Loopback and `NO_PROXY` targets are
never proxied.

Set `tunnelProxy` explicitly to pin a different proxy, or to `off` for direct
traffic. The proxy is resolved once when the gateway starts: if the tunnel is down
at that moment the gateway starts direct, and if the tunnel dies later the gateway
has to be `restart`ed.

## Serving the models in Harness

The plugin starts the gateway; the model route is ordinary `llm-pi-ai`
configuration in the profile patch:

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      zenproxy:
        apiKeyEnv: ZENPROXY_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:8787/v1
        models:
          - id: big-pickle
            contextWindow: 200000
            maxTokens: 32000
```

## The vendored snapshot

`vendor/zen-proxy` is a snapshot of the upstream project (MIT, see its
`LICENSE`), not a submodule, so the plugin works from a plain directory install.
It carries local patches documented in `vendor/zen-proxy/LOCAL-PATCH.md`:

- the caller's tools stay declared next to opencode's manifest, so the model
  sees DSH's own tools as real bindings;
- three budgets keep a merged request inside what the free tier serves
  (`MAX_TOOLS_ON_WIRE`, `MAX_TOOLS_BYTES`, `TOOL_DESCRIPTION_MAX`); tools past a
  budget keep the system-text description and stay callable by name;
- if the gate refuses the merged shape, the request retries with the manifest
  alone instead of failing.

Refresh it by copying a newer `zen-proxy.mjs` and its data files
(`agent-tools.json`, `agent-preamble.txt`, `models.json`, `public/`) into
`vendor/zen-proxy/` and re-applying the patch.

## Limitations

- The anonymous free tier is shared and sometimes saturated; it also requires the
  gateway to run under Bun. Add a Zen key for steadier service.
- `test` spends upstream allowance, and the free tier can queue a request for a
  long time.
- The gateway serves at most about 67 declared tools per request (measured), which
  is why the tool budgets exist.

## License

The plugin code is unlicensed for now; the vendored zen-proxy is MIT and keeps its
own `LICENSE`. Upstream: <https://github.com/leverpol9797/zenproxy>.

---

## خلاصهٔ فارسی

پلاگین DeepSeek Harness برای اجرا و مدیریت درگاه zen-proxy. درگاه را همراه هارنس
بالا می‌آورد، ابزار `zenproxy` را برای وضعیت/مدل‌ها/تست/تنظیمات/لاگ در اختیار مدل
می‌گذارد، ترافیک خروجی را در صورت وجود تونل از پروکسی آن عبور می‌دهد و مدل‌های
رایگان Zen را به مسیرهای `llm-pi-ai` وصل می‌کند. جزئیات پیکربندی در جدول‌های بالا
و در `vendor/zen-proxy/LOCAL-PATCH.md` آمده است.
