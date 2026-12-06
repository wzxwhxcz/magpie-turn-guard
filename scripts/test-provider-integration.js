// Optional real-Magpie routing test. Uses a temporary HOME/config, a copy of
// this plugin and localhost stand-ins only. Never reads a real account/key.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "turn-guard-magpie-"));
const pluginPath = join(root, "plugin");
mkdirSync(pluginPath);
for (const file of ["package.json", "turn-guard.entry.cjs", "turn-guard.provider.mjs", "turn-guard.hooks.js", "turn-guard.shared.js", "turn-guard.gateway.js", "panel"]) {
  cpSync(resolve(import.meta.dir, "..", file), join(pluginPath, file), { recursive: true });
}
const calls = { casa: [], summary: [], xingchi: [] };
let casaDown = false;
let summaryDown = false;
const upstream = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const kind = new URL(req.url).pathname.split("/")[1];
    const body = await req.json();
    assert(kind in calls, `unexpected fixture path: ${req.url}`);
    calls[kind].push(body);
    if ((kind === "casa" && casaDown) || (kind === "summary" && summaryDown)) {
      return Response.json({ error: { message: "fixture unavailable", type: "server_error" } }, { status: 503 });
    }
    const text = kind === "summary" ? "Fixture handoff: preserve the task, completed changes and pending work." : `answered by ${kind}`;
    const message = { id: "msg_fixture", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
    const response = {
      id: `resp_fixture_${kind}_${calls[kind].length}`, object: "response", created_at: 1, status: "completed", model: body.model,
      output: [message], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    };
    if (body.stream) {
      return new Response([
        { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json(response);
  },
});
const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = reserve.port;
reserve.stop(true);
const addr = `127.0.0.1:${port}`;
const base = `http://${addr}`;
const env = {
  ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, ".config"), XDG_CACHE_HOME: join(root, ".cache"),
  MAGPIE_ADDR: addr, MAGPIE_NO_ACCOUNTS: "1", MAGPIE_BUN: process.execPath, TURN_GUARD_STATE_PATH: "",
};
mkdirSync(join(root, ".config/magpie"), { recursive: true });
writeFileSync(join(root, ".config/magpie/settings.json"), JSON.stringify({ noAutoUpdate: true, noAutoDownload: true, noWSLAgents: true }));
let log = "";
let gateway;
async function cli(...args) {
  const process = Bun.spawn(["magpie", ...args], { env, cwd: root, stdout: "pipe", stderr: "pipe" });
  const timeout = setTimeout(() => process.kill(), 30000);
  try {
    const [out, err, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
    assert.equal(code, 0, `magpie ${args.slice(0, 3).join(" ")}: ${err}\n${out}`);
    return out;
  } finally { clearTimeout(timeout); }
}
async function waitForGateway() {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    if (gateway.exitCode !== null) throw new Error(`fixture Magpie exited: ${log}`);
    try { const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(500) }); if (res.status < 500) return; } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`fixture Magpie did not start: ${log}`);
}
try {
  gateway = Bun.spawn(["magpie", "serve"], { env, cwd: root, stdout: "pipe", stderr: "pipe" });
  const readLog = async (stream) => { for await (const b of stream) log += new TextDecoder().decode(b); };
  const logs = Promise.all([readLog(gateway.stdout), readLog(gateway.stderr)]);
  await waitForGateway();
  console.log("PASS integration/isolated-gateway-started");
  const keyOutput = await cli("gateway-key", "add", "fixture");
  const key = keyOutput.match(/sk-magpie-key-[\w-]+/)?.[0];
  assert(key, "fixture gateway-key add must return a key");
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex/config.toml"), `[model_providers.magpie]\nexperimental_bearer_token = "${key}"\n`);
  for (const [id, model] of [["casa", "gpt-6.2-sol"], ["xingchi", "gpt-6.1-sol"], ["summary", "fixture-summary"]]) {
    await cli("provider", "add", id, `url=${upstream.url}${id}/v1`, `responses=${upstream.url}${id}/v1`, "key=fixture", `models=${model}`, "list=off", "patience=off");
  }
  await cli("group", "auto", "off");
  await cli("plugin", "add", pluginPath);
  await cli("plugin", "options", pluginPath, JSON.stringify({
    gatewayUrl: `${base}/v1`, compactModel: "summary/fixture-summary", gatewayTimeoutMs: 30000, compactTimeoutMs: 15000,
  }));
  await cli("plugin", "builtin", "on", "middleware");
  await cli("plugin", "login", "guarded-xingchi", "--no-open");
  await cli("group", "add", "fixture-sol", "models=casa/gpt-6.2-sol,guarded-xingchi/gpt-6.1-sol", "routing=order", "stays=turn");
  console.log("PASS integration/provider-installed-and-routed");
  const input = [{ role: "user", content: "Integration task" }, ...Array.from({ length: 105 }, (_, i) => [
    { type: "function_call", name: "fixture", call_id: `call_${i}`, arguments: "{}" },
    { type: "function_call_output", call_id: `call_${i}`, output: "ok" },
  ]).flat(), { role: "user", content: "Continue" }];
  const ask = async (session, history = input) => {
    const res = await fetch(`${base}/v1/responses`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-session-id": session },
      body: JSON.stringify({ model: "group/fixture-sol", input: history, stream: true }), signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `routing request: ${text}\n${log.slice(-5000)}`);
    return text;
  };
  assert((await ask("casa-session")).includes("answered by casa"));
  assert.equal(calls.summary.length, 0);
  assert.equal(calls.xingchi.length, 0);
  assert(calls.casa[0].input.some((it) => it.call_id === "call_0"));
  console.log("PASS integration/casa-keeps-full-history-with-zero-compaction");
  casaDown = true;
  assert((await ask("fallback-session")).includes("answered by xingchi"));
  assert(calls.summary.length > 0);
  assert.equal(calls.xingchi.length, 1);
  assert(!calls.xingchi[0].input.some((it) => it.call_id === "call_0"));
  assert(calls.xingchi[0].input.some((it) => it.call_id === "call_104"));
  const count = calls.summary.length;
  console.log("PASS integration/casa-failure-enters-guard-and-compacts-only-xingchi");
  assert((await ask("fallback-session", [...input, { role: "user", content: "Next" }])).includes("answered by xingchi"));
  assert.equal(calls.summary.length, count);
  console.log("PASS integration/fallback-reuses-summary-with-real-host-session");
  console.log("Passed real Magpie provider routing integration (mock upstreams only).");
} finally {
  if (gateway) {
    gateway.kill("SIGTERM");
    const force = setTimeout(() => gateway.kill("SIGKILL"), 2000);
    await gateway.exited;
    clearTimeout(force);
  }
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
}
