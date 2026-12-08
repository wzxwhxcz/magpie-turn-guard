// Dynamic CommonJS entry for Magpie's plugin host.
// Magpie's host.js collects every exported function from this module at import
// time. Reading plugins.json here lets a single plugin package dynamically
// register one independent guarded-<id> provider per enabled relay target.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function resolveHome() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function configDirs() {
  const dirs = [];
  if (process.env.XDG_CONFIG_HOME) dirs.push(path.join(process.env.XDG_CONFIG_HOME, "magpie"));
  dirs.push(path.join(resolveHome(), ".config", "magpie"));
  dirs.push(process.cwd());
  return [...new Set(dirs.filter(Boolean))];
}

function isValidTargetId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) &&
    !id.includes("..") && !id.startsWith("guarded-") && !["group", "auto", "magpie"].includes(id);
}

function discoverTargets() {
  let myReal = __dirname;
  try { myReal = fs.realpathSync(__dirname); } catch {}
  for (const dir of configDirs()) {
    const file = path.join(dir, "plugins.json");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const list = Array.isArray(data?.plugins) ? data.plugins : [];
    const me = list.find((p) => {
      if (!p || typeof p.spec !== "string") return false;
      if (p.spec === __dirname || p.spec === myReal) return true;
      try { return fs.realpathSync(p.spec) === myReal; } catch { return false; }
    });
    if (!me) continue;
    const opts = me.options || {};
    if (opts.targets && typeof opts.targets === "object" && !Array.isArray(opts.targets)) {
      const enabled = Object.entries(opts.targets)
        .filter(([id, cfg]) => isValidTargetId(id) && cfg && typeof cfg === "object" && cfg.enabled === true)
        .map(([id]) => id)
        .sort();
      return enabled;
    }
    if (Array.isArray(opts.providers)) {
      const fromProviders = [...new Set(opts.providers.filter(isValidTargetId))].sort();
      return fromProviders;
    }
    break;
  }
  // fork.2: plugins.json usually carries no options; fall back to the real
  // Magpie provider ids (xingchiapi, omniai), not the old xingchi alias.
  return ["omniai", "xingchiapi"];
}

let providerModulePromise;
function loadProviderModule() {
  if (!providerModulePromise) providerModulePromise = import("./turn-guard.provider.mjs");
  return providerModulePromise;
}

const targets = discoverTargets();
for (const targetId of targets) {
  const safeKey = "guard_" + targetId.replace(/[^a-zA-Z0-9_]/g, "_");
  module.exports[safeKey] = async (input, options = {}) => {
    const { createGuardedProvider } = await loadProviderModule();
    return createGuardedProvider(targetId, input, options);
  };
}
