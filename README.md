# magpie-turn-guard

A [magpie](https://github.com/yetone/magpie) gateway plugin that folds long
Codex histories before they hit a provider's message, turn, or payload-size
caps. It combines an asynchronous summary hook, a synchronous final cap check,
embedded per-provider configuration panels (no local port), and dynamic
`guarded-<id>` direct-upstream providers so compaction runs **only when a
routing group selects a protected relay**. No Magpie source changes are
required.

This hook folds history **inside the gateway**. It does not start the Codex
client's native compaction lifecycle, update its local history, or produce its
compaction UI. Reusing Codex's summary prompt does not provide those behaviors.
An overflow-error replacement was investigated and does not provide automatic
recovery in the tested clients; see [native compaction probe](docs/native-compaction-probe.md).
An explicit App Server compaction probe also found task interruption, retained
user content, and separate-process writer ownership constraints; see
[active compaction integration results](docs/app-server-compaction-probe.md).
The follow-up gateway probe distinguishes retained content from upstream
message counts: Magpie can merge adjacent user messages during translation.

## Why

Some relays (e.g. Xingchi, verified 2026-11-25) reject a Responses request
once its `input` holds more than 20 user messages, or more than 100 model
turns (`session_turn_limit_exceeded`) — long before any token limit.
Codex always sends the full history and only compacts on a token budget,
so a session with many small turns dies on the turn count. Worse, once a
history is over the cap, even Codex's own `/compact` dies with it: the
compaction request carries the same over-cap history. The fold has to
happen *before* the cap.

## What it does

For the configured providers it
watches two counters of each request — user messages and model turns
(one model response = one turn) — and folds the history with **Codex's
summary prompt through Magpie** when either reaches its threshold:

- The hook sends the older history plus a `compaction_trigger` item to
  the same gateway as a side request (forwarding `instructions`, `store: false`,
  `stream: true`, and a low reasoning effort). Magpie answers the trigger by
  swapping it for Codex's official compact prompt and sealing the model's
  handoff summary into a `magpie1:` compaction item. Because Magpie runs
  `codexInputAs` *before* gateway hooks, the hook decodes `magpie1:` itself
  (rejecting Magpie's degraded local-fallback placeholders) and splices the
  official Codex summary user message directly into the live request, so
  upstream always sees a standard short history: head + one summary + recent
  tail.
- Folding is **incremental**: the hook remembers the folded frontier
  per session, so later requests only splice (no model call) until the
  spliced history would again reach a threshold — then a new
  compaction merges the previous item with the newly folded turns.
- Folding is **asynchronous**: magpie bounds the whole request-hook
  chain to ~30 s (a hook's `gatewayTimeoutMs` is clamped to at most
  30000 ms), and a compaction over a long history routinely takes
  longer — a hook that waits for it is timed out and its rewritten
  body discarded. So crossing a threshold only *starts* the fold in
  the background; a request below the caps can proceed, and once the fold
  has landed in the state file, later requests splice it in. The one
  exception: when the counts are about to hit the cap itself, the
  hook waits for the in-flight fold (up to 25 s, shortened to fit the
  configured hook budget) and splices it into that request.
- The synchronous middleware checks the **actual body after the hook**.
  If it is still at/over either cap, it returns HTTP 503 before provider
  routing. This also protects a request whose async hook was discarded by
  Magpie on timeout. The client can retry while the summary finishes; it
  may still end the task if its retry budget expires. No history is dropped
  without a summary, and no token usage is fabricated to trigger compaction.
- Background jobs have an independent timeout (`compactTimeoutMs`, 235 s
  by default), including reading the summary response. Expired jobs are
  cancelled and removed so a later request can start another attempt.
  Returning from the foreground hook does not cancel its background job.
- Session IDs are used when available, with validated legacy cache lookup.
  A second user message no longer loses a first-task summary, even on hosts
  without session IDs. Incompatible branches do not share pending jobs, and
  late results cannot overwrite a concurrently committed summary. State
  files are replaced atomically; compatible v2 caches remain usable.
- A compaction side request must itself stay under the caps, so a
  history that is already far over them (the hook was off, the session
  predates it) is folded **in slices**: each slice's request carries
  the previous slice's item, and the final item covers everything.
- Requests already containing a `compaction_trigger` (Codex's own
  `/compact`, the hook's side requests) pass through untouched —
  unless their history is already at/over a cap, which the provider
  would reject: then the history is folded first and the trigger
  re-appended, so the compaction runs on the folded history.
- If the client's own token-based compaction rewrites the history, its
  compaction item restarts the counts and this hook's state for the
  old history stops matching and is dropped.
- A failed async hook keeps any usable previous fold, or the original body.
  The synchronous check then rejects that body if it still reaches a cap.

## Install the Magpie gateway plugin

The plugin is a directory package: `package.json` declares
`magpie.name` ("turn-guard", the name the magpie GUI shows),
`magpie.hooks` (the hook file) and `magpie.options` (the template the
GUI's options editor starts from), plus `magpie.middleware` (the final
cap check). Install the whole directory, not the hooks file alone, and keep
Magpie's built-in `middleware` plugin enabled. Both entry points are required
for the final cap check; disabling the middleware removes that protection.

```sh
magpie plugin add /path/to/magpie-turn-guard
magpie plugin options /path/to/magpie-turn-guard '{"gatewayTimeoutMs":30000,"userThreshold":18,"turnThreshold":90}'
```

Configure global defaults or per-provider overrides (`options.targets.<id>`)
either in Magpie's UI (**Turn Guard · 自动压缩保护** sidebar page, the
**Configure Turn Guard** row action on any provider, Settings → Plugins panel,
or inside each `guarded-<id>` provider's editor) or directly via `plugins.json`.
All UI panels are pure static HTML using Magpie's built-in `_magpie/bridge.js`
and `providers:list` permission — **no local HTTP server or port is opened**.
Fallback is disabled by default; set `fallbackEnabled: true` and a direct
`fallbackModel` to enable a backup summary model, and enable
`localFallbackEnabled: true` separately if you want lossy local recovery as
the final degraded path.

The gateway bearer token is read at runtime from `~/.codex/config.toml`
(`[model_providers.magpie] experimental_bearer_token`); no secret is stored
in the plugin. Fold state is kept outside the plugin directory in
`~/.config/magpie/turn-guard-state.json` (falling back to `~/.cache/magpie/`
or temp dir) so state writes never trigger Magpie's path-plugin hot-reload
watcher (`pathstamp.go`) and kill in-flight background folds.

## Compact only when a group selects a protected relay (`guarded-<id>`)

The global hook sees `group/<id>` before Magpie picks a member. Do **not** add
`group` to `providers`. Instead, enable Turn Guard for any relay provider `<id>`
(such as `xingchi`, `omniai`, or `freegg`) in `options.targets.<id>` or via the
Turn Guard UI panel. The single plugin dynamically exports an independent
`guarded-<id>` provider for every enabled target, inheriting its upstream
endpoint, API key, custom `headers`, icon, and Magpie-cached model catalog and
display names. Unprotected members (such as Casa) receive the original history
and never run turn-guard compaction.

```sh
magpie plugin add /path/to/magpie-turn-guard
magpie plugin login guarded-xingchi --no-open

magpie group add "GPT-6.2 Astra" models=casa/gpt-6.2-astra,guarded-xingchi/gpt-6.1-sol routing=order stays=turn
magpie group add "GPT-6.2 Sol" models=casa/gpt-6.2-sol,casa/gpt-6.1-sol,guarded-xingchi/gpt-6.1-sol routing=order stays=turn
magpie group add "GPT-6.1 Sol" models=guarded-xingchi/gpt-6.1-sol routing=order stays=turn
```

`group add` replaces a group with the same name. To preserve an existing
group's other settings, update only its members instead:

```sh
magpie group set gpt-6.2-sol name='GPT-6.2 Sol' models=casa/gpt-6.2-sol,casa/gpt-6.1-sol,guarded-xingchi/gpt-6.1-sol
```

The group label follows the model's display capitalization. Its routing ID
stays lowercase (for example, `group/gpt-6.2-astra`), and provider/model IDs
remain exactly as Magpie lists them.

Enabling each `guarded-<id>` provider uses Magpie's keyless API sign-in method
and also works with account discovery disabled. It saves a non-secret
activation marker, not an upstream credential. For main inference,
`guarded-<id>` reads the matching `<id>` entry from Magpie's
`~/.config/magpie/providers.json` at runtime (reusing its upstream `responses`
URL, API key, custom `headers`, and `icon`) and resolves model display names
from Magpie's own model cache (`~/.cache/magpie/models/<id>.json` and
`~/.cache/magpie/models.json`). Requests connect **directly to the relay's
upstream endpoint** with the bare model ID. Compaction side requests still go
through Magpie's gateway using the bearer token from `~/.codex/config.toml` so
any configured direct primary/fallback provider can generate sealed summaries.
There is no separate server or daemon to run.

The guarded provider declares the Responses API; Magpie translates supported
client APIs into it. It uses the same validated, incremental cache and sliced
compaction as the direct-request hook. Near the caps, its fetch can await the
whole bounded compression job instead of returning after the hook's 25-second
foreground wait. It never forwards over-cap inference history when a summary
fails, times out, or is a degraded local fallback. It forwards an inference
once, preserving its response status, headers and stream; it does not retry
upstream inference errors. Cancelling a caller cancels its wait and forwarded
inference. A provider-only summary is cancelled when its last waiting caller
leaves; a background summary owned by the original hook is kept for reuse.

Main inference goes directly to Xingchi's upstream endpoint rather than looping
back through Magpie's gateway, so each request is recorded once in Magpie's
routing and usage logs, preserves the caller's original `agent` identity, and
does not re-run gateway hooks. `compactModel` and `fallbackModel`, when set,
must name a **direct** `provider/model`: wrapper and group references are
rejected to avoid recursive summaries. When `compactModel` is empty, the
primary summary uses `xingchi/gpt-6.1-sol`. Magpie's own summary timeout still
applies; increasing `compactTimeoutMs` does not bypass Magpie's four-minute
timeout. The defaults (150 s primary + 75 s backup, 235 s total) stay inside
that window so a slow Xingchi summary still lands before Magpie and Codex give
up; a summary that needs longer than 150 s wastes a slice and falls back.
The wrapper requires full history (an unresolved
`previous_response_id` is rejected) and does not accept `compaction_trigger`
requests addressed to it.

Rollback: replace `guarded-xingchi/gpt-6.1-sol` with
`xingchi/gpt-6.1-sol` in the affected groups. Direct Xingchi protection remains
available throughout; there is no need to delete summary state.

## Install the Codex native-compaction plugin

This repository also includes a Codex plugin that requests native compaction
after an idle turn boundary through the shared Codex App Server. It is a
separate integration from the Magpie gateway plugin above. It works when the
Codex CLI can connect to the App Server that owns the loaded thread; embedded
hosts without that control channel report the limitation instead of starting a
second server or interrupting an active task.

```sh
codex plugin marketplace add zcyoung2000/magpie-turn-guard
codex plugin add magpie-turn-guard@magpie-turn-guard
```

Codex may ask you to review and trust the plugin hooks. The default model
allowlist is `xingchi/gpt-6.1-sol`; only exact listed model names are counted
or compacted. The plugin's `turn-guard` skill provides status, configuration,
and explicit idle-session compaction commands. Its settings and session state
are stored under `~/.codex/magpie-turn-guard/` (or `TURN_GUARD_DATA` when set).

## Options

Set via magpie plugin options (JSON):

| Option | Default | Meaning |
|---|---|---|
| `providers` | `["xingchi"]` | Model-name prefixes the guard applies to |
| `userThreshold` | `18` | Start a background fold at this many user messages |
| `turnThreshold` | `90` | Start a background fold at this many model turns |
| `userCap` | `20` | Provider hard cap on user messages (`0` = disabled) |
| `turnCap` | `100` | Provider hard cap on model turns (`0` = disabled) |
| `bodyBytesThreshold` | `0` | Start a background fold when request JSON body reaches this many bytes (`0` = disabled) |
| `bodyBytesCap` | `0` | Hard cap on request JSON body bytes (`0` = disabled; useful for relays that return HTTP 413 on large payloads) |
| `targets` | `{ "xingchi": { "enabled": true } }` | Per-provider protection entries; each enabled `<id>` dynamically exports `guarded-<id>` and can override any threshold, cap, model list, summary model, or timeout |
| `keepRecentUsers` | `3` | User turns kept verbatim in the tail |
| `keepRecentTurns` | `20` | Model turns kept verbatim in the tail |
| `compactModel` | `""` | Model for the compaction side request; empty = the request's own model |
| `compactReasoningEffort` | `"low"` | Reasoning effort for compaction side requests; empty = omit |
| `compactTimeoutMs` | `235000` | Total lifetime of one background fold, including all slices and reading responses |
| `primaryAttemptTimeoutMs` | `150000` | Per-slice timeout for the primary summary model |
| `fallbackEnabled` | `false` | Try the selected backup model after a primary failure |
| `fallbackModel` | `""` | Direct `provider/model` used only for summary generation |
| `fallbackAttemptTimeoutMs` | `75000` | Per-slice timeout for the backup summary model |
| `localFallbackEnabled` | `false` | Allow a lossy local recovery item after both model paths fail or the total deadline expires |
| `retryCooldownMs` | `15000` | Backoff window after a non-timeout compaction failure to avoid tripping Magpie's 3-strike lockout |
| `gatewayUrl` | `http://127.0.0.1:3425/v1` | Gateway base URL for the side request |
| `gatewayTimeoutMs` | (host option) | The host clamps it to at most 30000 ms — that is the whole hook chain's budget. Folding itself runs in the background (see below), so 30000 is right. |

Earlier defaults were 19 users / 95 model turns. The new defaults allow more
time for a summary to finish. Saved plugin options override package defaults;
update those thresholds explicitly when upgrading if they still use the old values.

## Test

`test_gateway.py` is the v1-era end-to-end check (hand-written summary
path) and no longer applies to v2.

```sh
bun run test

# Optional: actual Magpie plugin host, catalog and group validation
bun run test:catalog

# Optional: full group fallback, temporary configuration, mock upstreams only
bun run test:integration
```

The gateway and provider regression suites copy the actual modules into isolated temporary
homes and use fake summary responses. They check that folded raw history
disappears from the outgoing request, that cached summaries survive another user
message and host restart, that stalled jobs expire, that late jobs cannot
overwrite a new summary, that incremental/sliced compaction preserves
instructions and tool boundaries, and that raw 100/105-turn requests get 503
instead of reaching the provider. Only the 25 s foreground wait is accelerated
to 5 ms; no real model, credentials, Magpie state, or user session is used.

The provider cases also check that Casa/group requests bypass the global
guard, provider requests wait for summaries, an unusable summary never sends
over-cap inference, cancellation respects shared jobs, client authentication
headers do not leak, and response errors/streams pass through once. The catalog
check runs the real installed Magpie host with account discovery off, enables
the keyless provider, and verifies its model can be used in a group without
making any inference request.

Validation on 2026-12-06: all 19 legacy compaction scenarios, 25 provider
regression scenarios (including dynamic multi-target exports, byte-size cap
compaction, upstream `/models` discovery, and icon inheritance), and
`test:catalog` (real Magpie CLI dynamic registration of `guarded-xingchi` +
`guarded-freegg`) passed. Live Magpie verification confirmed direct upstream
routing, single routing & usage recording, preserved caller `agent` identity,
inherited icons & Magpie model display names, and zero local ports.

The Codex plugin has a separate integration suite, which requires the Codex CLI
on `PATH` and uses an isolated temporary home plus a local fake model:

```sh
python3 scripts/test-codex-plugin.py
```

A saved `compactionItem` alone is not proof of application: verify that the
outgoing request contains it and has removed its folded prefix. The client UI
will still show the original history because this is gateway-side folding.

## License

This project is released under the [MIT License](LICENSE).
