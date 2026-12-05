// A routed provider, not an onProvider middleware: it is entered only when
// Magpie selects this group member. Casa's attempts never execute this code.
// Main inference goes directly to Xingchi's configured upstream endpoint (read
// from Magpie's providers.json) to avoid looping back through Magpie's gateway
// (which double-counts usage, drops caller agent identity, and re-runs hooks).
// Compaction summary requests still go through Magpie's gateway so any
// configured primary/fallback provider can generate sealed summaries.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gatewayToken, prepareForProvider } from "./turn-guard.hooks.js";
import { validateOptions, atCap } from "./turn-guard.shared.js";

const PROVIDER = "guarded-xingchi";
const UPSTREAM_PROVIDER = "xingchi";
const MODEL = "gpt-6.1-sol";
const TARGET = `${UPSTREAM_PROVIDER}/${MODEL}`;
const BASE = "turn-guard://local/v1";

let upstreamCache = null;

function resolveHome() {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function providersFilePaths() {
  const paths = [];
  if (process.env.XDG_CONFIG_HOME) {
    paths.push(join(process.env.XDG_CONFIG_HOME, "magpie", "providers.json"));
  }
  paths.push(join(resolveHome(), ".config", "magpie", "providers.json"));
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

function loadUpstreamProvider(providerId = UPSTREAM_PROVIDER) {
  for (const filePath of providersFilePaths()) {
    let mtimeMs;
    try {
      mtimeMs = statSync(filePath).mtimeMs;
    } catch {
      continue;
    }
    if (upstreamCache && upstreamCache.filePath === filePath &&
        upstreamCache.mtimeMs === mtimeMs && upstreamCache.providerId === providerId) {
      return upstreamCache.value;
    }
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8"));
      const list = Array.isArray(data?.providers) ? data.providers : [];
      const entry = list.find((p) => p && p.id === providerId);
      if (!entry) {
        upstreamCache = { filePath, mtimeMs, providerId, value: null };
        return null;
      }
      const rawUrl = [entry.responses, entry.url, entry.chat].find((u) => typeof u === "string" && u.trim())?.trim() || "";
      const apiKey = extractApiKey(entry);
      if (!rawUrl || !apiKey) {
        upstreamCache = { filePath, mtimeMs, providerId, value: null };
        return null;
      }
      const url = new URL(rawUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        upstreamCache = { filePath, mtimeMs, providerId, value: null };
        return null;
      }
      const trimmed = url.href.replace(/\/+$/, "");
      const responsesUrl = trimmed.endsWith("/responses") ? trimmed : `${trimmed}/responses`;
      const headers = {};
      if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
        for (const [k, v] of Object.entries(entry.headers)) {
          if (typeof v === "string" && v) headers[k] = v;
        }
      }
      const value = { responsesUrl, key: apiKey, headers };
      upstreamCache = { filePath, mtimeMs, providerId, value };
      return value;
    } catch {
      upstreamCache = null;
      return null;
    }
  }
  upstreamCache = null;
  return null;
}

function errorResponse(status, message) {
  return Response.json({ error: { type: "turn_guard_error", message } }, { status });
}

async function guardedFetch(input, init = {}, options) {
  const signal = init.signal;
  signal?.throwIfAborted();
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if ((init.method || (input instanceof Request ? input.method : "POST")).toUpperCase() !== "POST" ||
      !url.pathname.endsWith("/responses")) {
    return errorResponse(400, "guarded-xingchi supports POST /responses only");
  }
  let body;
  try {
    const raw = init.body ?? (input instanceof Request ? await input.text() : "");
    body = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
  } catch {
    return errorResponse(400, "invalid Responses request JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      ![MODEL, `${PROVIDER}/${MODEL}`].includes(body.model)) {
    return errorResponse(400, "guarded-xingchi only serves gpt-6.1-sol");
  }
  if (body.previous_response_id) {
    return errorResponse(400, "guarded-xingchi requires full input history; unresolved previous_response_id is not supported");
  }
  if (typeof body.input === "string") body.input = [{ role: "user", content: body.input }];
  if (!Array.isArray(body.input)) return errorResponse(400, "Responses input must be a string or an array");
  // A compaction sent to the wrapper itself would recurse into its summary
  // route. The engine's own summary requests always name a direct provider.
  if (body.input.some((item) => item?.type === "compaction_trigger")) {
    return errorResponse(400, "send compaction requests to a direct provider/model, not guarded-xingchi");
  }
  const opts = validateOptions(options);
  opts.providers = [UPSTREAM_PROVIDER];
  const token = gatewayToken();
  if (!token) return errorResponse(503, "Magpie gateway credential is missing from the Codex provider configuration");
  const upstream = loadUpstreamProvider(UPSTREAM_PROVIDER);
  if (!upstream) {
    return errorResponse(503, "Xingchi upstream URL or API key is missing from Magpie providers.json");
  }
  const incoming = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  const session = incoming.get("x-turn-guard-session") || incoming.get("x-magpie-session") || incoming.get("x-session-id") || incoming.get("session_id") || "";
  const forwarded = { ...body, model: TARGET };
  const prepared = await prepareForProvider(forwarded, { options: opts, signal, session }) || forwarded;
  signal?.throwIfAborted();
  if (atCap(prepared.input, opts)) {
    return errorResponse(503, "turn-guard: no usable context summary was produced; over-limit history was not sent to Xingchi");
  }
  // Never forward the wrapper account's sentinel key, cookies or arbitrary
  // client auth headers. Apply Xingchi's configured headers and API key
  // directly from Magpie's providers.json and send directly to upstream.
  const headers = new Headers({
    "content-type": "application/json",
    "accept": body.stream ? "text/event-stream" : "application/json",
  });
  for (const [name, value] of Object.entries(upstream.headers)) {
    headers.set(name, value);
  }
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${upstream.key}`);
  }
  if (!headers.has("user-agent")) {
    headers.set("user-agent", "turn-guard/2.7");
  }
  if (session && !headers.has("session_id")) {
    headers.set("session_id", session);
  }
  const upstreamBody = { ...prepared, model: MODEL };
  // Exactly one direct inference request to Xingchi's upstream endpoint,
  // avoiding a second hop back through Magpie's gateway.
  return fetch(upstream.responsesUrl, {
    method: "POST", headers, body: JSON.stringify(upstreamBody), signal,
  });
}

export default async function TurnGuardProvider(_input, options = {}) {
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "Xingchi · Turn Guard",
        npm: "@ai-sdk/openai",
        api: BASE,
        models: {
          [MODEL]: {
            name: "GPT-6.1 Sol · Turn Guard",
            reasoning: true,
            tool_call: true,
            limit: { context: 272000, output: 64000 },
            modalities: { input: ["text", "image"], output: ["text"] },
            variants: Object.fromEntries(["low", "medium", "high", "xhigh", "max", "ultra"].map((level) => [level, {}])),
          },
        },
      };
    },
    auth: {
      provider: PROVIDER,
      methods: [{
        type: "api",
        keyless: true,
        label: "Enable local guard (reuse Magpie configuration)",
        authorize: async () => gatewayToken()
            ? { type: "success", key: "turn-guard-local" }
            : { type: "failed", error: "Configure Magpie's Codex gateway credential before enabling the local guard" },
      }],
      loader: async () => ({
        baseURL: BASE,
        apiKey: "turn-guard-local",
        fetch: (input, init) => guardedFetch(input, init, options),
      }),
    },
    "chat.headers": async (input, output) => {
      if (input.model?.providerID === PROVIDER && input.sessionID) {
        output.headers["x-turn-guard-session"] = input.sessionID;
      }
    },
  };
}
