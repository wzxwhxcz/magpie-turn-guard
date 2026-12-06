// A targeted real-host contract check, without starting a gateway or sending
// inference. Verifies dynamic multi-provider registration, keyless login,
// catalog exposure, group membership, and provider panel metadata.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "turn-guard-catalog-"));
const plugin = join(root, "plugin");
mkdirSync(plugin);
for (const name of ["package.json", "turn-guard.entry.cjs", "turn-guard.provider.mjs", "turn-guard.hooks.js", "turn-guard.shared.js", "turn-guard.gateway.js", "panel"]) {
  cpSync(resolve(import.meta.dir, "..", name), join(plugin, name), { recursive: true });
}
mkdirSync(join(root, ".codex"));
writeFileSync(join(root, ".codex/config.toml"), '[model_providers.magpie]\nexperimental_bearer_token = "catalog-fixture"\n');
mkdirSync(join(root, ".config", "magpie"), { recursive: true });
writeFileSync(join(root, ".config", "magpie", "providers.json"), JSON.stringify({
  providers: [
    { id: "xingchi", name: "星驰", responses: "https://xingchi.invalid/v1", key: "k1", models: ["gpt-6.1-sol"] },
    { id: "freegg", name: "freegg", responses: "https://freegg.invalid/v1", key: "k2", models: ["gpt-6.1-sol", "gpt-6.2-sol"] },
  ],
}));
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
  await cli("plugin", "options", plugin, JSON.stringify({
    providers: ["xingchi", "freegg"],
    targets: {
      xingchi: { enabled: true },
      freegg: { enabled: true, userThreshold: 0, userCap: 0, turnThreshold: 0, turnCap: 0, bodyBytesThreshold: 1024000, bodyBytesCap: 1382400 },
    },
  }));
  await cli("plugin", "login", "guarded-xingchi", "--no-open");
  await cli("plugin", "login", "guarded-freegg", "--no-open");
  const info = JSON.parse(await cli("plugin", "--json"));
  const pXingchi = info.providers.find((p) => p.id === "guarded-xingchi");
  const pFreegg = info.providers.find((p) => p.id === "guarded-freegg");
  assert(pXingchi?.signedIn, "guarded-xingchi must be signed in");
  assert(pFreegg?.signedIn, "guarded-freegg must be signed in");
  assert.equal(pXingchi.methods[0].keyless, true);
  assert.equal(pFreegg.methods[0].keyless, true);
  assert(pXingchi.models.some((m) => m.id === "gpt-6.1-sol"));
  assert(pFreegg.models.some((m) => m.id === "gpt-6.2-sol"));
  const models = await cli("models");
  assert(models.includes("guarded-xingchi/gpt-6.1-sol"), "catalog must expose guarded-xingchi/gpt-6.1-sol");
  assert(models.includes("guarded-freegg/gpt-6.2-sol"), "catalog must expose guarded-freegg/gpt-6.2-sol");
  await cli("group", "add", "fixture", "models=guarded-xingchi/gpt-6.1-sol,guarded-freegg/gpt-6.1-sol", "routing=order", "stays=turn");
  const group = await cli("group", "fixture");
  assert(group.includes("guarded-xingchi/gpt-6.1-sol"));
  assert(group.includes("guarded-freegg/gpt-6.1-sol"));
  console.log("PASS real Magpie: dynamic multi-provider (guarded-xingchi + guarded-freegg), keyless activation, model catalog and group membership (zero inference requests)");
} finally {
  rmSync(root, { recursive: true, force: true });
}
