import { DEFAULTS, directHookProviders, resolveTargetOptions, atCap } from "./turn-guard.shared.js";

// Runs AFTER the async hook, including when Magpie discarded a timed-out hook.
// Async hooks cannot reject; this separate middleware is the final safety check.
export function onRequest(body, ctx) {
  const rawOptions = ctx.options || {};
  if (!body || !Array.isArray(body.input) || typeof body.model !== "string") return;
  const slash = body.model.indexOf("/");
  if (slash <= 0) return;
  const provider = body.model.slice(0, slash);
  const modelName = body.model.slice(slash + 1);
  if (!directHookProviders(rawOptions).includes(provider)) return;
  let opts;
  try {
    opts = resolveTargetOptions(rawOptions, provider, modelName);
  } catch {
    opts = { ...DEFAULTS, ...rawOptions };
  }
  if (atCap(body.input, opts, body)) {
    ctx.reject(503, "turn-guard: no usable context summary is ready for this history. Retry shortly while compaction runs; the over-limit history was not sent to the provider.");
  }
}
