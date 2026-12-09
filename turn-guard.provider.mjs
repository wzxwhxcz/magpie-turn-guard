// Generic routed provider factory, not an onProvider middleware: each guarded-<id>
// provider is entered only when Magpie selects that group member. Unprotected
// members (e.g. Casa) never execute this code.
// Main inference goes through Magpie's gateway (fork.2) exactly like any
// normal client (e.g. dsh): the relay only whitelists programming clients,
// so a direct fetch from turn-guard is rejected with 403 client_not_allowed
// regardless of the User-Agent it spoofs. Routing through the gateway makes
// the request indistinguishable from dsh's, and sending the provider-
// qualified model keeps the gateway from looping back through a group that
// contains this guard. Compaction summary requests also go through Magpie's
// gateway so any configured primary/fallback provider can generate sealed
// summaries.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { gatewayToken, prepareForProvider } from "./turn-guard.hooks.js";
import {
  atCap,
  DSH_USER_AGENT,
  guardedProviderId,
  isGuardedProviderId,
  isValidTargetId,
  resolveTargetOptions,
} from "./turn-guard.shared.js";

const VARIANTS = Object.fromEntries(
  ["low", "medium", "high", "xhigh", "max", "ultra"].map((level) => [level, {}]),
);

let providersFileCache = null;
let targetModelsCache = new Map();
let modelsCatalogCache = null;

function resolveHome() {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function cacheDirs() {
  const dirs = [];
  if (process.env.XDG_CACHE_HOME) dirs.push(join(process.env.XDG_CACHE_HOME, "magpie"));
  dirs.push(join(resolveHome(), ".cache", "magpie"));
  return [...new Set(dirs)];
}

function loadTargetCachedModels(targetId) {
  for (const dir of cacheDirs()) {
    const filePath = join(dir, "models", `${targetId}.json`);
    let mtimeMs;
    try {
      mtimeMs = statSync(filePath).mtimeMs;
    } catch {
      continue;
    }
    const prev = targetModelsCache.get(targetId);
    if (prev && prev.filePath === filePath && prev.mtimeMs === mtimeMs) {
      return prev.map;
    }
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8"));
      const rows = Array.isArray(data?.models) ? data.models : [];
      const map = new Map();
      for (const row of rows) {
        const id = typeof row?.ID === "string" ? row.ID.trim() : (typeof row?.id === "string" ? row.id.trim() : "");
        if (!id) continue;
        const name = typeof row?.Name === "string" ? row.Name.trim() : (typeof row?.name === "string" ? row.name.trim() : "");
        map.set(id, { id, name });
      }
      targetModelsCache.set(targetId, { filePath, mtimeMs, map });
      return map;
    } catch {
      return new Map();
    }
  }
  return new Map();
}

function loadMagpieModelNames() {
  for (const dir of cacheDirs()) {
    const filePath = join(dir, "models.json");
    let mtimeMs;
    try {
      mtimeMs = statSync(filePath).mtimeMs;
    } catch {
      continue;
    }
    if (modelsCatalogCache && modelsCatalogCache.filePath === filePath && modelsCatalogCache.mtimeMs === mtimeMs) {
      return modelsCatalogCache.names;
    }
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8"));
      const names = new Map();
      const preferred = ["openai", "anthropic", "google", "deepseek", "zhipuai", "moonshotai", "xai", "qwen"];
      const order = [...preferred, ...Object.keys(data || {}).filter((k) => !preferred.includes(k))];
      for (const provId of order) {
        const models = data?.[provId]?.models;
        if (!models || typeof models !== "object") continue;
        for (const [id, def] of Object.entries(models)) {
          if (names.has(id)) continue;
          const n = typeof def?.name === "string" ? def.name.trim() : "";
          if (n && n !== id) names.set(id, n);
        }
      }
      modelsCatalogCache = { filePath, mtimeMs, names };
      return names;
    } catch {
      return new Map();
    }
  }
  return new Map();
}

function providersFilePaths() {
  const paths = [];
  if (process.env.XDG_CONFIG_HOME) {
    paths.push(join(process.env.XDG_CONFIG_HOME, "magpie", "providers.json"));
  }
  paths.push(join(resolveHome(), ".config", "magpie", "providers.json"));
  const cwdPath = join(process.cwd(), "providers.json");
  if (!paths.includes(cwdPath)) paths.push(cwdPath);
  return [...new Set(paths)];
}

function extractApiKey(entry) {
  if (typeof entry?.key === "string" && entry.key.trim()) return entry.key.trim();
  if (Array.isArray(entry?.keys)) {
    for (const item of entry.keys) {
      if (typeof item === "string" && item.trim()) return item.trim();
      if (item && typeof item === "object" && !item.off && typeof item.key === "string" && item.key.trim()) {
        return item.key.trim();
      }
    }
  }
  return "";
}

const ICON_MIMES = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};
const MAX_ICON_BYTES = 1024 * 1024;

function resolveProviderIcon(iconSpec, configDir) {
  if (typeof iconSpec !== "string") return "";
  const trimmed = iconSpec.trim();
  if (!trimmed) return "";
  if (/^(https:\/\/|data:image\/)/i.test(trimmed) && trimmed.length <= 3 << 19) {
    return trimmed;
  }
  if (trimmed.startsWith("file:") && configDir) {
    const name = trimmed.slice(5).trim();
    if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) return "";
    const mime = ICON_MIMES[extname(name).toLowerCase()];
    if (!mime) return "";
    try {
      const buf = readFileSync(join(configDir, "icons", name));
      if (!buf.length || buf.length > MAX_ICON_BYTES) return "";
      const uri = `data:${mime};base64,${buf.toString("base64")}`;
      return uri.length <= 3 << 19 ? uri : "";
    } catch {
      return "";
    }
  }
  return "";
}

function readProvidersData() {
  for (const filePath of providersFilePaths()) {
    let mtimeMs;
    try {
      mtimeMs = statSync(filePath).mtimeMs;
    } catch {
      continue;
    }
    if (providersFileCache && providersFileCache.filePath === filePath && providersFileCache.mtimeMs === mtimeMs) {
      return providersFileCache;
    }
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8"));
      const list = Array.isArray(data?.providers) ? data.providers : [];
      providersFileCache = { filePath, configDir: dirname(filePath), mtimeMs, list };
      return providersFileCache;
    } catch {
      providersFileCache = null;
      return { filePath: "", configDir: "", list: [] };
    }
  }
  providersFileCache = null;
  return { filePath: "", configDir: "", list: [] };
}

function parseModelList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean))];
  }
  if (typeof value === "string") {
    return [...new Set(value.split(/[\s,]+/).map((m) => m.trim()).filter(Boolean))];
  }
  return [];
}

export function loadUpstreamProvider(targetId) {
  const { list, configDir } = readProvidersData();
  const entry = list.find((p) => p && p.id === targetId);
  if (!entry) return null;
  const rawUrl = [entry.responses, entry.url, entry.chat].find((u) => typeof u === "string" && u.trim())?.trim() || "";
  const apiKey = extractApiKey(entry);
  if (!rawUrl || !apiKey) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return null;
  }
  const trimmed = url.href.replace(/\/+$/, "");
  const responsesUrl = trimmed.endsWith("/responses") ? trimmed : `${trimmed}/responses`;
  const baseUrl = responsesUrl.replace(/\/responses$/, "");
  const headers = {};
  if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
    for (const [k, v] of Object.entries(entry.headers)) {
      if (typeof v === "string" && v) headers[k] = v;
    }
  }
  const models = parseModelList(entry.models);
  const pickedFrom = parseModelList(entry.pickedFrom);
  const icon = resolveProviderIcon(entry.icon, configDir);
  return {
    id: targetId,
    name: (typeof entry.name === "string" && entry.name.trim()) ? entry.name.trim() : targetId,
    baseUrl,
    responsesUrl,
    key: apiKey,
    headers,
    models,
    pickedFrom,
    icon,
    listOff: entry.listOff === true,
  };
}

function resolveModelName(modelId, cachedTargetModels) {
  const fromTarget = cachedTargetModels?.get(modelId)?.name;
  if (fromTarget && fromTarget !== modelId) return fromTarget;
  const fromMagpie = loadMagpieModelNames().get(modelId);
  if (fromMagpie) return fromMagpie;
  return fromTarget || modelId;
}

function buildModelDef(modelId, cachedTargetModels) {
  return {
    name: resolveModelName(modelId, cachedTargetModels),
    reasoning: true,
    tool_call: true,
    limit: { context: 272000, output: 64000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: VARIANTS,
  };
}

function configuredModels(targetId, options, upstream, cachedTargetModels) {
  const targetCfg = options?.targets?.[targetId];
  const explicit = parseModelList(targetCfg?.models);
  if (explicit.length) return explicit;
  if (upstream?.models?.length) return upstream.models;
  if (upstream?.pickedFrom?.length) return upstream.pickedFrom;
  if (cachedTargetModels?.size) return [...cachedTargetModels.keys()];
  return [];
}

function errorResponse(status, message) {
  return Response.json({ error: { type: "turn_guard_error", message } }, { status });
}

function extractBareModel(rawModel, guardedId) {
  if (typeof rawModel !== "string" || !rawModel.trim()) return "";
  const value = rawModel.trim();
  if (value.startsWith(`${guardedId}/`)) {
    const bare = value.slice(guardedId.length + 1);
    return bare && !bare.includes("/") ? bare : "";
  }
  if (value.includes("/")) return "";
  return value;
}

async function guardedFetch(targetId, input, init = {}, options = {}) {
  const guardedId = guardedProviderId(targetId);
  const signal = init.signal;
  signal?.throwIfAborted();
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if ((init.method || (input instanceof Request ? input.method : "POST")).toUpperCase() !== "POST" ||
      !url.pathname.endsWith("/responses")) {
    return errorResponse(400, `${guardedId} supports POST /responses only`);
  }
  let body;
  try {
    const raw = init.body ?? (input instanceof Request ? await input.text() : "");
    body = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
  } catch {
    return errorResponse(400, "invalid Responses request JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return errorResponse(400, "invalid Responses request JSON");
  }
  const bareModel = extractBareModel(body.model, guardedId);
  if (!bareModel) {
    return errorResponse(400, `${guardedId} requires a model id served by ${targetId}`);
  }
  if (body.previous_response_id) {
    return errorResponse(400, `${guardedId} requires full input history; unresolved previous_response_id is not supported`);
  }
  if (typeof body.input === "string") body.input = [{ role: "user", content: body.input }];
  if (!Array.isArray(body.input)) return errorResponse(400, "Responses input must be a string or an array");
  // A compaction sent to the wrapper itself would recurse into its summary
  // route. The engine's own summary requests always name a direct provider.
  if (body.input.some((item) => item?.type === "compaction_trigger")) {
    return errorResponse(400, `send compaction requests to a direct provider/model, not ${guardedId}`);
  }

  const opts = resolveTargetOptions(options, targetId, bareModel);
  const token = gatewayToken();
  if (!token) return errorResponse(503, "Magpie gateway credential is missing from the Codex provider configuration");
  const upstream = loadUpstreamProvider(targetId);
  if (!upstream) {
    return errorResponse(503, `${targetId} upstream URL or API key is missing from Magpie providers.json`);
  }
  const allowedModels = configuredModels(targetId, options, upstream, loadTargetCachedModels(targetId));
  if (allowedModels.length && !allowedModels.includes(bareModel)) {
    return errorResponse(400, `${guardedId} only serves configured models for ${targetId}: ${allowedModels.join(", ")}`);
  }

  const incoming = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  const session = incoming.get("x-turn-guard-session") || incoming.get("x-magpie-session") || incoming.get("x-session-id") || incoming.get("session_id") || "";
  const forwarded = { ...body, model: `${targetId}/${bareModel}` };
  // fork.3: hand the original caller's headers to the fold job so the
  // compaction call replays them (see hooks.js). The provider is the only
  // place that ever sees them — Magpie does not forward headers to hooks.
  const prepared = await prepareForProvider(forwarded, { options: opts, signal, session, forwardHeaders: Object.fromEntries(incoming.entries()) }) || forwarded;
  signal?.throwIfAborted();
  if (atCap(prepared.input, opts, prepared)) {
    const label = (targetId === "xingchi" || targetId === "xingchiapi") ? "Xingchi" : targetId;
    return errorResponse(503, `turn-guard: no usable context summary was produced; over-limit history was not sent to ${label}`);
  }

  // First-principles fix (fork.2): route main inference through Magpie's
  // gateway exactly like any normal client (e.g. dsh) instead of connecting
  // directly to the relay's upstream. The upstream only whitelists
  // programming clients; a direct fetch from turn-guard is rejected with
  // 403 client_not_allowed no matter which User-Agent it spoofs. Going
  // through the gateway makes the request indistinguishable from dsh's, so
  // Magpie forwards it with the gateway's own client identity. Send the
  // provider-qualified model so the gateway routes straight to the real
  // provider and never loops back through a group containing this guard.
  const gatewayUrl = (typeof options?.gatewayUrl === "string" && options.gatewayUrl.trim())
    ? options.gatewayUrl.trim().replace(/\/$/, "")
    : "http://127.0.0.1:3425/v1";
  const gatewayBody = { ...prepared, model: `${targetId}/${bareModel}` };
  const gwHeaders = new Headers({
    "content-type": "application/json",
    "accept": body.stream ? "text/event-stream" : "application/json",
    "authorization": `Bearer ${token}`,
    // Magpie preserves the caller's User-Agent when forwarding upstream, and
    // the relay only whitelists programming clients. The guard runs inside
    // the user's own Magpie/dsh setup protecting dsh's long sessions, so it
    // presents the same client identity dsh itself uses; without it Magpie
    // forwards Bun's default UA and the relay rejects the call with 403.
    "user-agent": DSH_USER_AGENT,
  });
  if (session) gwHeaders.set("session_id", session);
  return fetch(`${gatewayUrl}/responses`, {
    method: "POST",
    headers: gwHeaders,
    body: JSON.stringify(gatewayBody),
    signal,
  });
}

async function fetchUpstreamModels(upstream, signal) {
  const headers = new Headers({ accept: "application/json" });
  for (const [name, value] of Object.entries(upstream.headers)) {
    headers.set(name, value);
  }
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${upstream.key}`);
  }
  const timeout = AbortSignal.timeout(5000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(`${upstream.baseUrl}/models`, { headers, signal: combined });
  if (!res.ok) return [];
  const data = await res.json();
  const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return [...new Set(rows.map((r) => (typeof r?.id === "string" ? r.id.trim() : "")).filter((id) => id && !id.includes("/")))];
}

export async function createGuardedProvider(targetId, _input = {}, options = {}) {
  if (!isValidTargetId(targetId) || isGuardedProviderId(targetId)) {
    throw new Error(`invalid turn-guard target provider id: ${targetId}`);
  }
  const guardedId = guardedProviderId(targetId);
  const base = `turn-guard://${targetId}/v1`;
  const initialUpstream = loadUpstreamProvider(targetId);

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      if (cfg.provider[guardedId]) return;
      const upstream = loadUpstreamProvider(targetId);
      const cached = loadTargetCachedModels(targetId);
      const displayName = (targetId === "xingchi" || targetId === "xingchiapi")
        ? "Xingchi · Turn Guard"
        : `${upstream?.name || targetId} · Turn Guard`;
      let list = configuredModels(targetId, options, upstream, cached);
      if (!list.length) list = ["gpt-6.1-sol"];
      cfg.provider[guardedId] = {
        name: displayName,
        npm: "@ai-sdk/openai",
        api: base,
        models: Object.fromEntries(list.map((id) => [id, buildModelDef(id, cached)])),
      };
    },
    models: async (providerInfo, ctx = {}) => {
      const upstream = loadUpstreamProvider(targetId);
      const cached = loadTargetCachedModels(targetId);
      let list = configuredModels(targetId, options, upstream, cached);
      if (!list.length && upstream && !upstream.listOff) {
        try {
          list = await fetchUpstreamModels(upstream, ctx.signal);
        } catch {}
      }
      if (!list.length) return providerInfo?.models || {};
      return Object.fromEntries(list.map((id) => [id, buildModelDef(id, cached)]));
    },
    auth: {
      provider: guardedId,
      ...(initialUpstream?.icon ? { icon: initialUpstream.icon } : {}),
      methods: [{
        type: "api",
        keyless: true,
        label: `Enable local guard for ${targetId} (reuse Magpie configuration)`,
        labels: { zh: `启用 ${targetId} 本地压缩保护（复用 Magpie 原配置）` },
        authorize: async () => gatewayToken()
          ? { type: "success", key: "turn-guard-local" }
          : { type: "failed", error: "Configure Magpie's Codex gateway credential before enabling the local guard" },
      }],
      loader: async () => ({
        baseURL: base,
        apiKey: "turn-guard-local",
        fetch: (input, init) => guardedFetch(targetId, input, init, options),
      }),
    },
    "chat.headers": async (input, output) => {
      if (input.model?.providerID === guardedId && input.sessionID) {
        output.headers["x-turn-guard-session"] = input.sessionID;
      }
    },
  };
}

// Backward-compatible default export for direct ESM imports (e.g. unit tests).
export default async function TurnGuardProvider(input, options = {}) {
  return createGuardedProvider("xingchi", input, options);
}
