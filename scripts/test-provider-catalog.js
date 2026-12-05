// A targeted real-host contract check, without starting a gateway or sending
// inference. In particular, privacy mode must not hide this local provider.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "turn-guard-catalog-"));
const plugin = join(root, "plugin");
mkdirSync(plugin);
for (const name of ["package.json", "turn-guard.provider.mjs", "turn-guard.hooks.js", "turn-guard.shared.js", "turn-guard.gateway.js"]) {
  cpSync(resolve(import.meta.dir, "..", name), join(plugin, name));
}
mkdirSync(join(root, ".codex"));
writeFileSync(join(root, ".codex/config.toml"), '[model_providers.magpie]\nexperimental_bearer_token = "catalog-fixture"\n');
// No server runs on this reserved ephemeral address. CLI operations build and
// inspect an isolated plugin host; they cannot reach the user's gateway.
const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const addr = `127.0.0.1:${reserve.port}`;
reserve.stop(true);
const env = {
  ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, ".config"), XDG_CACHE_HOME: join(root, ".cache"),
  MAGPIE_ADDR: addr, MAGPIE_BUN: process.execPath, MAGPIE_NO_ACCOUNTS: "1", TURN_GUARD_STATE_PATH: "",
};
async function cli(...args) {
  const child = Bun.spawn(["magpie", ...args], { env, cwd: root, stdout: "pipe", stderr: "pipe" });
  const timeout = setTimeout(() => child.kill(), 30000);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assert.equal(code, 0, `magpie ${args.slice(0, 2).join(" ")}: ${err}\n${out}`);
    return out;
  } finally { clearTimeout(timeout); }
}
try {
  await cli("plugin", "add", plugin);
  await cli("plugin", "login", "guarded-xingchi", "--no-open");
  const info = JSON.parse(await cli("plugin", "--json"));
  const provider = info.providers.find((p) => p.id === "guarded-xingchi");
  assert(provider?.signedIn);
  assert.equal(provider.methods[0].keyless, true);
  assert(provider.models.some((m) => m.id === "gpt-6.1-sol"));
  const models = await cli("models");
  assert(models.includes("guarded-xingchi/gpt-6.1-sol"), "real Magpie catalog must expose the model even with accounts off");
  // Group validation must now resolve the actual provider/model from the
  // catalog; this is the exact contract that the OAuth fixture failed.
  await cli("group", "add", "fixture", "models=guarded-xingchi/gpt-6.1-sol", "routing=order", "stays=turn");
  const group = await cli("group", "fixture");
  assert(group.includes("guarded-xingchi/gpt-6.1-sol"));
  console.log("PASS real Magpie: keyless activation, model catalog and group membership with account discovery off (zero inference requests)");
} finally {
  rmSync(root, { recursive: true, force: true });
}
