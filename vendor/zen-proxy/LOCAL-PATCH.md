# Local patch: caller tools stay on the wire (within the free-tier limits)

This directory holds a snapshot of [zen-proxy](../../../zenproxy) (MIT). The
snapshot carries local changes that are not in the upstream project yet.

## Why

The free-tier gate used to refuse any tool manifest that was not opencode's
own, even with opencode's manifest riding along. zen-proxy therefore sent the
manifest alone and only described the caller's other tools in the system text,
so a model never saw them as real tool bindings.

Measured again on 2026-12-16 against the live gateway: caller tools alongside
opencode's manifest are accepted, and the model answers with the caller's tool
names (the Anthropic route has always merged them, which is why Claude Code
never had this limitation).

## But the free tier has limits

The same measurements showed the gateway refuses requests that get too big:

| request | declared tools | result |
|---|---|---|
| 12 caller tools + manifest | 12 | 200 |
| 56 caller tools + manifest | 64 | 200 |
| 59 caller tools + manifest | 67 | 200 |
| 60 caller tools + manifest | 68 | refused (free-limit) |
| 70 caller tools + manifest | 77 | refused (free-limit) |

The refusal is the "Free usage limit reached" answer, and it also appears for
requests that are individually fine when the anonymous allowance is low: the
free tier meters what it serves, so a heavy request fails sooner than a light
one. The exact ceiling is not a documented constant; treat it as an allowance,
not a contract.

## What changed

- `config.mergeCallerTools` (`MERGE_CALLER_TOOLS=0` restores the old wire):
  the chat route keeps the caller's tools declared next to the manifest.
- Three budgets keep a merged request light:
  - `maxToolsOnWire` (`MAX_TOOLS_ON_WIRE`, default 64): declared tools.
  - `maxToolsBytes` (`MAX_TOOLS_BYTES`, default 48000): JSON size of the
    declared tools.
  - `toolDescriptionMax` (`TOOL_DESCRIPTION_MAX`, default 240): caller tool
    descriptions are shortened before declaring them.
  Tools past a budget keep the old system-text description and stay callable
  by name. The gateway log reports the split.
- Everything the reply layer already did still applies: a call is kept only
  when the caller offered it or it maps to one of the caller's tools through
  `bridgeAliasMap`; caller tools get argument coercion and required-field fill.
- If the gate refuses the merged shape (`FreeTierError` / `FreeUsageLimitError`
  / "free tier can only be used"), the request retries once with the manifest
  alone instead of failing.

## Upstream test expectations

Running the project's own suite against this snapshot leaves the pre-existing
`identityFor` failures plus six tests that assert the old "manifest alone"
wire (`a pinned caller is bridged...`, `an unpinned tool caller gets the
manifest alone`, ...). Those assertions describe the behaviour this patch
deliberately changes; no relay, retry or rotation test regressed.
