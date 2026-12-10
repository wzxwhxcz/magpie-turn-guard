// Pure helpers shared by Bun's asynchronous hook, dynamic providers, and Magpie's synchronous JS runtime.
export const GUARDED_PREFIX = "guarded-";

// fork.3: the client identity the guarded provider already presents to the
// gateway for main inference (dsh's real User-Agent). The compaction call
// uses it as the fallback identity when the original request headers are
// not available: Magpie does not forward headers to async hooks, so a
// direct call has no original headers to replay.
export const DSH_USER_AGENT = "OpenAI/JS 7.59.0 dsh-profile/dsh-team";

// fork.3: keep only headers that are safe to replay on a new request to the
// same gateway. Drop hop-by-hop headers and content-length/type (the new
// request sets its own body). Everything else — User-Agent, Accept, session
// ids, x-* identity headers, Authorization — passes through, so the
// upstream sees the compaction call as the original programming client.
const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "accept-encoding",
]);
export function sanitizeForwardHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  const entries = typeof Headers !== "undefined" && headers instanceof Headers
    ? [...headers.entries()]
    : Object.entries(headers);
  for (const [k, v] of entries) {
    if (typeof k !== "string" || typeof v !== "string" || !v) continue;
    if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

export const DEFAULTS = {
  // Keep both the legacy alias id and the real Magpie provider id so the
  // hook protects direct calls to either; the guarded providers themselves
  // register only for the real ids (see entry.cjs fallback).
  providers: ["xingchi", "xingchiapi", "omniai"],
  userThreshold: 18,
  turnThreshold: 90,
  userCap: 20,
  turnCap: 100,
  bodyBytesThreshold: 0,
  bodyBytesCap: 0,
  keepRecentUsers: 3,
  keepRecentTurns: 20,
  compactModel: "",
  compactReasoningEffort: "low",
  compactTimeoutMs: 235000,
  primaryAttemptTimeoutMs: 150000,
  fallbackAttemptTimeoutMs: 75000,
  fallbackEnabled: false,
  fallbackModel: "",
  localFallbackEnabled: false,
  localRecoveryRetryMs: 60000,
  retryCooldownMs: 15000,
  gatewayUrl: "http://127.0.0.1:3425/v1",
  targets: { xingchi: { enabled: true }, xingchiapi: { enabled: true }, omniai: { enabled: true } },
};

export const TARGET_OVERRIDE_KEYS = [
  "userThreshold",
  "turnThreshold",
  "userCap",
  "turnCap",
  "bodyBytesThreshold",
  "bodyBytesCap",
  "keepRecentUsers",
  "keepRecentTurns",
  "compactModel",
  "compactReasoningEffort",
  "compactTimeoutMs",
  "primaryAttemptTimeoutMs",
  "fallbackAttemptTimeoutMs",
  "fallbackEnabled",
  "fallbackModel",
  "localFallbackEnabled",
  "localRecoveryRetryMs",
  "retryCooldownMs",
  "models",
];

export function isGuardedProviderId(id) {
  return typeof id === "string" && id.startsWith(GUARDED_PREFIX) && id.length > GUARDED_PREFIX.length;
}

export function guardedProviderId(targetId) {
  return `${GUARDED_PREFIX}${targetId}`;
}

export function targetIdFromGuarded(id) {
  return isGuardedProviderId(id) ? id.slice(GUARDED_PREFIX.length) : "";
}

export function isValidTargetId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) &&
    !id.includes("..") && !isGuardedProviderId(id) && !["group", "auto", "magpie"].includes(id);
}

export function enabledTargets(options = {}) {
  const targets = options?.targets;
  if (targets && typeof targets === "object" && !Array.isArray(targets)) {
    const out = [];
    for (const [id, cfg] of Object.entries(targets)) {
      if (isValidTargetId(id) && cfg && typeof cfg === "object" && cfg.enabled === true) {
        out.push(id);
      }
    }
    return out.sort();
  }
  const providers = Array.isArray(options?.providers) ? options.providers : DEFAULTS.providers;
  return [...new Set(providers.filter(isValidTargetId))].sort();
}

export function directHookProviders(options = {}) {
  const base = Array.isArray(options?.providers) ? options.providers.filter((p) => typeof p === "string" && p) : DEFAULTS.providers;
  const targets = options?.targets;
  if (targets && typeof targets === "object" && !Array.isArray(targets)) {
    const fromTargets = Object.entries(targets)
      .filter(([id, cfg]) => isValidTargetId(id) && cfg && typeof cfg === "object" && cfg.enabled === true)
      .map(([id]) => id);
    return [...new Set([...base, ...fromTargets])];
  }
  return [...new Set(base)];
}

function validateModelRef(key, value) {
  if (typeof value !== "string") {
    throw new Error(`${key} must name a direct provider/model, not a routing group or guarded provider`);
  }
  if (!value) return;
  if (!/^[^/\s]+\/[^\s]+$/.test(value)) {
    throw new Error(`${key} must name a direct provider/model, not a routing group or guarded provider`);
  }
  const prefix = value.split("/")[0];
  if (["group", "auto"].includes(prefix) || isGuardedProviderId(prefix)) {
    throw new Error(`${key} must name a direct provider/model, not a routing group or guarded provider`);
  }
}

export function validateOptions(options = {}, context = {}) {
  const opts = { ...DEFAULTS, ...options };
  validateModelRef("compactModel", opts.compactModel);
  validateModelRef("fallbackModel", opts.fallbackModel);
  for (const key of ["fallbackEnabled", "localFallbackEnabled"]) {
    if (typeof opts[key] !== "boolean") throw new Error(`${key} must be a boolean`);
  }
  if (opts.fallbackEnabled && !opts.fallbackModel) throw new Error("启用备用模型前请选择模型");
  const effectivePrimary = opts.compactModel || context.defaultModel || "xingchi/gpt-6.1-sol";
  if (opts.fallbackEnabled && opts.fallbackModel === effectivePrimary) {
    throw new Error("主模型与备用模型不能相同");
  }

  const positiveInts = [
    opts.keepRecentUsers,
    opts.keepRecentTurns,
    opts.compactTimeoutMs,
    opts.primaryAttemptTimeoutMs,
    opts.fallbackAttemptTimeoutMs,
    opts.localRecoveryRetryMs,
  ];
  const nonNegInts = [
    opts.userCap,
    opts.userThreshold,
    opts.turnCap,
    opts.turnThreshold,
    opts.bodyBytesCap,
    opts.bodyBytesThreshold,
  ];
  if (!positiveInts.every((n) => Number.isInteger(n) && n > 0) ||
      !nonNegInts.every((n) => Number.isInteger(n) && n >= 0) ||
      !Number.isFinite(opts.retryCooldownMs) || opts.retryCooldownMs < 0) {
    throw new Error("turn-guard limits must be valid integers with thresholds and retained history below the caps");
  }

  const userActive = opts.userCap > 0 || opts.userThreshold > 0;
  const turnActive = opts.turnCap > 0 || opts.turnThreshold > 0;
  const bytesActive = opts.bodyBytesCap > 0 || opts.bodyBytesThreshold > 0;
  if (!userActive && !turnActive && !bytesActive) {
    throw new Error("turn-guard limits must enable at least one cap (user, turn, or body bytes)");
  }
  if (userActive && (opts.userCap < 4 || opts.userThreshold <= 0 || opts.userThreshold >= opts.userCap || opts.keepRecentUsers >= opts.userCap - 2)) {
    throw new Error("turn-guard limits must be positive integers with thresholds and retained history below the caps");
  }
  if (turnActive && (opts.turnCap < 6 || opts.turnThreshold <= 0 || opts.turnThreshold >= opts.turnCap || opts.keepRecentTurns >= opts.turnCap - 1)) {
    throw new Error("turn-guard limits must be positive integers with thresholds and retained history below the caps");
  }
  if (bytesActive && (opts.bodyBytesCap < 16384 || opts.bodyBytesThreshold <= 0 || opts.bodyBytesThreshold >= opts.bodyBytesCap)) {
    throw new Error("turn-guard limits: bodyBytesCap must be at least 16384 bytes and above bodyBytesThreshold");
  }

  if (!Array.isArray(opts.providers) || opts.providers.some((p) => typeof p !== "string" || !p)) {
    throw new Error("providers must be a list of provider ids");
  }
  if (opts.targets !== undefined) {
    if (!opts.targets || typeof opts.targets !== "object" || Array.isArray(opts.targets)) {
      throw new Error("targets must be an object keyed by provider id");
    }
  }
  const url = new URL(opts.gatewayUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment");
  }
  opts.gatewayUrl = url.href.replace(/\/$/, "");
  return opts;
}

export function resolveTargetOptions(options = {}, targetId = "", modelName = "") {
  const rawTargets = options?.targets;
  const targetCfg = targetId && rawTargets && typeof rawTargets === "object" && !Array.isArray(rawTargets)
    ? rawTargets[targetId]
    : null;
  const merged = { ...DEFAULTS, ...options };
  if (targetCfg && typeof targetCfg === "object" && !Array.isArray(targetCfg)) {
    for (const key of TARGET_OVERRIDE_KEYS) {
      if (targetCfg[key] !== undefined && targetCfg[key] !== null) {
        merged[key] = targetCfg[key];
      }
    }
  }
  const defaultModel = targetId && modelName ? `${targetId}/${modelName}` : (targetId ? `${targetId}/gpt-6.1-sol` : "xingchi/gpt-6.1-sol");
  return validateOptions(merged, { defaultModel });
}

export function isUserMsg(item) {
  return item && item.role === "user" && (item.type === "message" || item.type === undefined);
}

export function isAssistantMsg(item) {
  return item && item.role === "assistant" && (item.type === "message" || item.type === undefined);
}

export function isClientMsg(item) {
  return item && (item.type === "message" || item.type === undefined) &&
    (item.role === "user" || item.role === "developer" || item.role === "system");
}

export function isCompaction(item) {
  return item && (item.type === "compaction" || item.type === "compaction_summary");
}

export function isTrigger(item) {
  return item && item.type === "compaction_trigger";
}

export const MODEL_SIDE = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "web_search_call",
  "local_shell_call",
  "mcp_call",
]);
export const TOOL_OUT = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
  "local_shell_call_output",
]);

// A compaction item expands to one summary user message upstream.
// fork.5: count EVERY model-side item as a turn — one assistant message
// or one tool call — instead of collapsing consecutive model-side items
// into a single turn. Xingchi's session limit counts model replies, and
// for tool-heavy dsh sessions the collapsed count undercounts it ~3x
// (observed 2026-12-10: a real session measured 35 collapsed turns while
// Xingchi reported 100, so the hook never fired and the session died).
// Counting outputs can only overcount, which folds early; undercounting
// is fatal. Retention (keepRecentTurns) is now also in output units: a
// folded request must stay under Xingchi's output-based cap, so keeping
// 20 collapsed turns of tool-dense history would not fit.
export function countStats(items, start = 0) {
  let users = 0;
  let turns = 0;
  for (let i = start; i < items.length; i++) {
    const it = items[i];
    if (!it || typeof it !== "object") continue;
    if (isUserMsg(it) || isCompaction(it)) {
      users++;
    } else if (isAssistantMsg(it) || MODEL_SIDE.has(it.type)) {
      turns++;
    }
  }
  return { users, turns };
}

function utf8Bytes(str) {
  if (typeof Buffer !== "undefined") return Buffer.byteLength(str, "utf8");
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

export function bodyBytes(input, body = null) {
  const payload = body && typeof body === "object" ? { ...body, input } : { input };
  return utf8Bytes(JSON.stringify(payload));
}

export function atCap(input, opts, body = null) {
  const stats = countStats(input);
  // Magpie replaces a trigger with one more user message (the compact prompt).
  const users = stats.users + (input.some(isTrigger) ? 1 : 0);
  if (opts.userCap > 0 && users >= opts.userCap) return true;
  if (opts.turnCap > 0 && stats.turns >= opts.turnCap) return true;
  if (opts.bodyBytesCap > 0 && bodyBytes(input, body) >= opts.bodyBytesCap) return true;
  return false;
}

export function belowThresholds(input, stats, opts, body = null) {
  if (opts.userThreshold > 0 && stats.users >= opts.userThreshold) return false;
  if (opts.turnThreshold > 0 && stats.turns >= opts.turnThreshold) return false;
  if (opts.bodyBytesThreshold > 0 && bodyBytes(input, body) >= opts.bodyBytesThreshold) return false;
  return true;
}

export function isNearCap(input, stats, opts, body = null) {
  if (opts.userCap > 0 && stats.users >= opts.userCap - 1) return true;
  if (opts.turnCap > 0 && stats.turns >= opts.turnCap - 3) return true;
  if (opts.bodyBytesCap > 0 && bodyBytes(input, body) >= Math.floor(opts.bodyBytesCap * 0.92)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Fork change: deterministic tool-output pruning, ported from fusion-bypass
// (v1.2.0). Before an expensive LLM summary is triggered, oversized tool
// outputs in the old region are truncated to a cap. This is free, synchronous
// and lossless for the conversation backbone (user + assistant text is kept);
// only bulky tool evidence is shortened. It reduces the bytes the summarizer
// has to process and can bring a request under the byte threshold without
// any model call at all.
// ---------------------------------------------------------------------------
export const PRUNE_TOOL_OUTPUT_CHARS = 1500;

function toolOutputText(item) {
  if (!item || typeof item !== "object" || !TOOL_OUT.has(item.type)) return null;
  const out = item.output;
  if (typeof out === "string") return out;
  if (Array.isArray(out)) {
    return out.map((p) => (p && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("");
  }
  return null;
}

export function truncateToolOutput(item, maxChars = PRUNE_TOOL_OUTPUT_CHARS) {
  const text = toolOutputText(item);
  if (text === null || text.length <= maxChars) return item;
  const kept = text.slice(0, maxChars);
  const clone = { ...item };
  clone.output = kept + `\n…[tool output truncated by turn-guard: kept ${maxChars} of ${text.length} chars]`;
  return clone;
}

// Truncate oversized tool outputs in the old region (everything before the
// protected tail: the last keepUsers user turns / keepTurns model turns).
// Returns { items, changed, truncated }.
export function pruneToolOutputs(items, keepUsers = 3, keepTurns = 20, maxChars = PRUNE_TOOL_OUTPUT_CHARS) {
  // Find the start of the protected tail: protect from the keepUsers-th user
  // message from the end onward (that user message and everything after it).
  // Previously this used (keepUsers+1)th user + 1, which over-protected the
  // tail of the preceding turn.
  let seenUsers = 0;
  let protectedFrom = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    if (isUserMsg(items[i])) {
      seenUsers++;
      if (seenUsers === keepUsers) {
        protectedFrom = i;
        break;
      }
    }
  }
  // Also protect the last keepTurns model turns: protect from the first
  // model-side item of the keepTurns-th turn from the end onward.
  let seenTurns = 0;
  let inTurn = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (!it || typeof it !== "object") continue;
    if (isAssistantMsg(it) || MODEL_SIDE.has(it.type)) {
      if (!inTurn) {
        seenTurns++;
        inTurn = true;
        if (seenTurns === keepTurns) {
          protectedFrom = Math.min(protectedFrom, i);
          break;
        }
      }
    } else if (isUserMsg(it) || TOOL_OUT.has(it.type) || isClientMsg(it)) {
      inTurn = false;
    }
  }
  if (protectedFrom <= 0) return { items, changed: false, truncated: 0 };
  let changed = false;
  let truncated = 0;
  const out = items.slice();
  for (let i = 0; i < protectedFrom; i++) {
    if (TOOL_OUT.has(out[i]?.type)) {
      const after = truncateToolOutput(out[i], maxChars);
      if (after !== out[i]) {
        out[i] = after;
        changed = true;
        truncated++;
      }
    }
  }
  return { items: out, changed, truncated };
}
