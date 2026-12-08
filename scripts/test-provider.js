// Run each case with its own HOME and copied plugin, never a live account.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const scenarios = [
  "registration", "passthrough-stream", "upstream-error", "over-cap", "slices",
  "cached-summary", "restart-cache", "branch-cache", "summary-failure", "summary-timeout",
  "cancel-summary", "cancel-shared-summary", "cancel-inference", "invalid-requests", "recursive-summary",
  "missing-credential", "missing-upstream", "provider-options", "group-bypass", "fallback-success", "local-recovery",
  "local-timeout-recovery", "local-cache-retry", "multi-slice-sticky-fallback", "multi-slice-tight-budget", "multi-target-byte-cap", "dynamic-entry-exports",
];
const scenario = process.argv[2];
if (!scenario) {
  for (const name of scenarios) {
    const root = mkdtempSync(join(tmpdir(), "turn-guard-provider-"));
    try {
      const child = spawnSync(process.execPath, [import.meta.path, name, root], {
        encoding: "utf8", timeout: 30000,
        env: { ...process.env, HOME: root, TURN_GUARD_STATE_PATH: "" },
      });
      process.stdout.write(child.stdout || "");
      process.stderr.write(child.stderr || "");
      assert.equal(child.status, 0, `${name} failed: ${child.error || ""}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(`Passed ${scenarios.length} isolated provider scenarios.`);
} else {
  const root = process.argv[3];
  process.env.HOME = root;
  delete process.env.TURN_GUARD_STATE_PATH;
  const statePath = join(root, ".config", "magpie", "turn-guard-state.json");
  mkdirSync(join(root, ".codex"), { recursive: true });
  writeFileSync(join(root, ".codex/config.toml"), '[model_providers.magpie]\nexperimental_bearer_token = "fixture-gateway-key"\n');
  mkdirSync(join(root, ".config", "magpie"), { recursive: true });
  writeFileSync(join(root, ".config", "magpie", "providers.json"), JSON.stringify({
    providers: [{
      id: "xingchi",
      responses: "https://upstream.fixture.test/v1",
      key: "fixture-xingchi-key",
      headers: {
        Originator: "codex_exec",
        "User-Agent": "codex_exec/fixture",
      },
      models: ["gpt-6.1-sol"],
    }],
  }));
  const pluginDir = join(root, "plugin");
  mkdirSync(pluginDir);
  for (const name of ["turn-guard.entry.cjs", "turn-guard.provider.mjs", "turn-guard.hooks.js", "turn-guard.shared.js", "turn-guard.gateway.js"]) {
    copyFileSync(resolve(import.meta.dir, "..", name), join(pluginDir, name));
  }
  const entry = pathToFileURL(join(pluginDir, "turn-guard.provider.mjs")).href;
  const { default: plugin, createGuardedProvider } = await import(entry);
  const { countStats, atCap, DEFAULTS } = await import(pathToFileURL(join(pluginDir, "turn-guard.shared.js")).href);
  const { onRequest: hook } = await import(pathToFileURL(join(pluginDir, "turn-guard.hooks.js")).href);
  const { onRequest: guard } = await import(pathToFileURL(join(pluginDir, "turn-guard.gateway.js")).href);
  const user = (text) => ({ role: "user", content: text });
  const rounds = (n, from = 0) => Array.from({ length: n }, (_, i) => [
    { type: "function_call", name: "fixture", call_id: `call_${from + i}`, arguments: "{}" },
    { type: "function_call_output", call_id: `call_${from + i}`, output: "ok" },
  ]).flat();
  const short = { model: "gpt-6.1-sol", instructions: "keep my instructions", input: [user("task"), ...rounds(2)], stream: true };
  const long = { ...short, input: [user("task"), ...rounds(100)] };
  const snapshot = structuredClone(long);
  const summaries = [], inferences = [];
  const summary = (text = "real fixture summary") => Response.json({ output: [{
    type: "compaction", encrypted_content: "magpie1:" + Buffer.from(text).toString("base64"),
  }] });
  const summaryTexts = (body) => body.input.flatMap((item) =>
    Array.isArray(item.content) ? item.content.map((part) => part.text || "") : typeof item.content === "string" ? [item.content] : []);
  const upstream = () => new Response('data: {"type":"response.completed"}\n\n', {
    headers: { "content-type": "text/event-stream", "x-fixture": "preserved" },
  });
  let summaryFetch = () => summary();
  let inferenceFetch = () => upstream();
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const request = { url, ...init, parsed: body };
    const headers = new Headers(init.headers);
    if (body.input.some((it) => it.type === "compaction_trigger")) {
      assert.equal(url, "http://127.0.0.1:3425/v1/responses");
      assert.equal(headers.get("authorization"), "Bearer fixture-gateway-key");
      assert(!atCap(body.input, DEFAULTS), "each summary slice must fit the provider caps");
      summaries.push(request);
      return summaryFetch(request);
    }
    // fork.2: main inference also goes through Magpie's gateway (like dsh),
    // with the provider-qualified model, so the gateway routes straight to
    // the real provider. The upstream fixture URL is no longer hit directly.
    assert.equal(url, "http://127.0.0.1:3425/v1/responses", "fork.2: inference must go through Magpie gateway");
    assert.equal(headers.get("authorization"), "Bearer fixture-gateway-key");
    assert.equal(headers.get("user-agent"), "OpenAI/JS 7.59.0 dsh-profile/dsh-team", "fork.2: gateway call must carry dsh client identity");
    assert.equal(body.model, "xingchi/gpt-6.1-sol", "fork.2: gateway must receive provider-qualified model id");
    assert(!atCap(body.input, DEFAULTS), "an over-cap inference must never leave the wrapper");
    inferences.push(request);
    return inferenceFetch(request);
  };
  const getHooks = (options = {}) => plugin({}, { gatewayTimeoutMs: 100, compactTimeoutMs: 1000, ...options });
  const getFetch = async (options) => (await (await getHooks(options)).auth.loader()).fetch;
  const call = (f, body = long, init = {}) => f("turn-guard://local/v1/responses", {
    method: "POST", headers: { "x-turn-guard-session": "fixture-session" }, body: JSON.stringify(body), ...init,
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));

  if (scenario === "registration") {
    const hooks = await getHooks();
    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider["guarded-xingchi"].npm, "@ai-sdk/openai");
    assert(cfg.provider["guarded-xingchi"].models["gpt-6.1-sol"].variants.xhigh);
    const existing = { provider: { "guarded-xingchi": { name: "custom" } } };
    await hooks.config(existing);
    assert.equal(existing.provider["guarded-xingchi"].name, "custom");
    assert.equal(hooks.auth.methods[0].type, "api");
    assert.equal(hooks.auth.methods[0].keyless, true);
    assert.equal((await hooks.auth.methods[0].authorize()).key, "turn-guard-local");
    const output = { headers: {} };
    await hooks["chat.headers"]({ model: { providerID: "casa" }, sessionID: "other" }, output);
    assert.deepEqual(output.headers, {});
    await hooks["chat.headers"]({ model: { providerID: "guarded-xingchi" }, sessionID: "s1" }, output);
    assert.equal(output.headers["x-turn-guard-session"], "s1");
  } else if (scenario === "passthrough-stream") {
    let push;
    inferenceFetch = () => new Response(new ReadableStream({ start(c) { push = c; } }), {
      headers: { "content-type": "text/event-stream", "x-fixture": "preserved" },
    });
    const res = await call(await getFetch(), short, { headers: {
      authorization: "Bearer sentinel-must-not-leak", cookie: "secret-cookie", "x-api-key": "secret-key",
      "x-turn-guard-session": "s2", "x-magpie-caller-agent": "pi",
    } });
    assert.equal(res.headers.get("x-fixture"), "preserved");
    assert.equal(summaries.length, 0);
    const h = new Headers(inferences[0].headers);
    assert.equal(h.get("cookie"), null);
    assert.equal(h.get("x-api-key"), null);
    assert.equal(h.get("session_id"), "s2");
    // fork.2: upstream.headers (originator / user-agent) are no longer
    // applied to inference; the gateway forwards with its own identity.
    assert.deepEqual(inferences[0].parsed, { ...short, model: "xingchi/gpt-6.1-sol" });
    push.enqueue(new TextEncoder().encode("first chunk\n"));
    const reader = res.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "first chunk\n");
    push.enqueue(new TextEncoder().encode("second chunk\n"));
    push.close();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "second chunk\n");
    assert.equal((await reader.read()).done, true);
  } else if (scenario === "upstream-error") {
    inferenceFetch = () => new Response("upstream quota", { status: 429, headers: { "retry-after": "5" } });
    const res = await call(await getFetch(), short);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "5");
    assert.equal(await res.text(), "upstream quota");
    assert.equal(inferences.length, 1, "do not retry failed inference or duplicate side effects");
  } else if (["over-cap", "slices", "cached-summary", "restart-cache", "branch-cache"].includes(scenario)) {
    let release;
    summaryFetch = async () => { await new Promise((r) => { release = r; }); return summary(); };
    const fetcher = await getFetch();
    let settled = false;
    const first = call(fetcher).then((r) => { settled = true; return r; });
    await tick();
    assert.equal(settled, false, "provider fetch must wait beyond the gateway hook budget");
    assert.equal(inferences.length, 0);
    release();
    assert.equal((await first).status, 200);
    assert.deepEqual(countStats(inferences[0].parsed.input), { users: 2, turns: 20 });
    assert(!inferences[0].parsed.input.some((it) => it.call_id === "call_0"));
    assert.deepEqual(long, snapshot, "never mutate the client/casa history");
    summaryFetch = () => summary();
    if (scenario === "cached-summary" || scenario === "restart-cache") {
      if (scenario === "restart-cache") {
        // A fresh engine module emulates a host restart, with only disk state.
        const restarted = await import(pathToFileURL(join(pluginDir, "turn-guard.hooks.js")).href + "?restart");
        const prepared = await restarted.prepareForProvider({ ...long, model: "xingchi/gpt-6.1-sol" }, {
          options: { ...DEFAULTS }, session: "fixture-session",
        });
        assert(!atCap(prepared.input, DEFAULTS));
      } else {
        await call(fetcher, { ...long, input: [...long.input, user("next task")] });
      }
      assert.equal(summaries.length, 1, "reuse an exact cached prefix after another user message or restart");
    } else if (scenario === "branch-cache") {
      const branch = structuredClone(long);
      branch.input[2].output = "different branch";
      await call(fetcher, branch);
      assert.equal(summaries.length, 2, "incompatible branches must be summarized independently");
    } else if (scenario === "slices") {
      const huge = { ...long, input: [user("different task"), ...rounds(260)] };
      await call(fetcher, huge);
      assert.equal(summaries.length, 4, "260 turns need three summary slices in addition to the first task");
      assert.deepEqual(countStats(inferences.at(-1).parsed.input), { users: 2, turns: 20 });
    }
  } else if (scenario === "summary-failure") {
    summaryFetch = () => summary("magpie compacted this conversation without a model (timeout)");
    const res = await call(await getFetch());
    assert.equal(res.status, 503);
    assert((await res.text()).includes("not sent to Xingchi"));
    assert.equal(inferences.length, 0);
    assert.equal(summaries.length, 1, "failed summaries must not loop/retry inside one provider attempt");
  } else if (scenario === "fallback-success") {
    summaryFetch = (r) => r.parsed.model === "summary/primary"
      ? new Response("primary unavailable", { status: 503 })
      : summary("fallback model preserved the task status");
    const res = await call(await getFetch({ compactModel: "summary/primary", fallbackEnabled: true,
      fallbackModel: "summary/fallback", primaryAttemptTimeoutMs: 500, fallbackAttemptTimeoutMs: 500 }));
    assert.equal(res.status, 200);
    assert.deepEqual(summaries.map((r) => r.parsed.model), ["summary/primary", "summary/fallback"]);
    assert(summaryTexts(inferences[0].parsed).some((text) => text.includes("fallback model preserved the task status")));
  } else if (scenario === "local-recovery") {
    summaryFetch = () => new Response("summary unavailable", { status: 503 });
    const res = await call(await getFetch({ compactModel: "summary/primary", fallbackEnabled: true,
      fallbackModel: "summary/fallback", localFallbackEnabled: true,
      primaryAttemptTimeoutMs: 500, fallbackAttemptTimeoutMs: 500 }));
    assert.equal(res.status, 200);
    assert.deepEqual(summaries.map((r) => r.parsed.model), ["summary/primary", "summary/fallback"]);
    const recovery = summaryTexts(inferences[0].parsed).find((text) => text.includes("turn-guard local recovery"));
    assert(recovery?.includes("NOT a model summary"));
    assert(recovery?.includes("task"));
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(Object.values(state.sessions)[0].quality, "local");
  } else if (scenario === "local-timeout-recovery") {
    let summarySignal;
    summaryFetch = (request) => { summarySignal = request.signal; return new Promise(() => {}); };
    const res = await call(await getFetch({ compactModel: "summary/primary", localFallbackEnabled: true,
      compactTimeoutMs: 40, primaryAttemptTimeoutMs: 1000 }));
    assert.equal(res.status, 200, "the local recovery item must be persisted after the overall deadline aborts model work");
    assert.equal(summarySignal.aborted, true);
    assert.equal(inferences.length, 1);
    const recovery = summaryTexts(inferences[0].parsed).find((text) => text.includes("turn-guard local recovery"));
    assert(recovery?.includes("NOT a model summary"));
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(Object.values(state.sessions)[0].quality, "local");
  } else if (scenario === "local-cache-retry") {
    const options = { compactModel: "summary/primary", localFallbackEnabled: true, localRecoveryRetryMs: 1 };
    summaryFetch = () => new Response("summary unavailable", { status: 503 });
    assert.equal((await call(await getFetch(options))).status, 200);
    summaryFetch = () => summary("model summary replaced the local recovery item");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await call(await getFetch(options))).status, 200);
    assert.equal(summaries.length, 2, "retry from raw history instead of treating the local recovery item as a model summary");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(Object.values(state.sessions)[0].quality, "model");
  } else if (scenario === "summary-timeout") {
    let signal;
    summaryFetch = (r) => { signal = r.signal; return new Promise(() => {}); };
    const res = await call(await getFetch({ compactTimeoutMs: 40 }));
    assert.equal(res.status, 503);
    assert(signal.aborted);
    assert.equal(inferences.length, 0);
  } else if (scenario === "cancel-summary" || scenario === "cancel-shared-summary") {
    let signal, release;
    summaryFetch = (r) => { signal = r.signal; return new Promise((resolve) => { release = () => resolve(summary()); }); };
    const controller = new AbortController();
    const fetcher = await getFetch();
    const first = call(fetcher, long, { signal: controller.signal });
    const rejected = assert.rejects(first, { name: "AbortError" });
    await tick();
    const second = scenario === "cancel-shared-summary" ? call(fetcher) : null;
    await tick();
    controller.abort();
    await rejected;
    assert.equal(signal.aborted, !second, "one caller must not cancel another caller's shared job");
    assert.equal(inferences.length, 0);
    if (second) {
      release();
      assert.equal((await second).status, 200);
      assert.equal(summaries.length, 1);
      assert.equal(inferences.length, 1);
    }
  } else if (scenario === "cancel-inference") {
    inferenceFetch = (r) => new Promise((_, reject) => r.signal.addEventListener("abort", () => reject(r.signal.reason), { once: true }));
    const controller = new AbortController();
    const pending = call(await getFetch(), short, { signal: controller.signal });
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await tick();
    controller.abort();
    await rejected;
    assert.equal(inferences[0].signal.aborted, true);
  } else if (scenario === "invalid-requests") {
    const f = await getFetch();
    for (const body of [
      { ...short, model: "group/gpt-6.2-sol" }, { ...short, model: "other" },
      { ...short, input: {} }, { ...short, previous_response_id: "unresolved" },
      { ...short, input: [{ type: "compaction_trigger" }] },
    ]) assert.equal((await call(f, body)).status, 400);
    assert.equal((await f("turn-guard://local/v1/messages", { method: "POST", body: "{}" })).status, 400);
    assert.equal((await f("turn-guard://local/v1/responses", { method: "POST", body: "invalid" })).status, 400);
    assert.equal(inferences.length + summaries.length, 0);
    assert.equal((await call(f, { ...short, input: "hello" })).status, 200);
  } else if (scenario === "recursive-summary") {
    for (const compactModel of ["guarded-xingchi/gpt-6.1-sol", "group/gpt-6.2-sol", "auto/gpt-6.1-sol"]) {
      await assert.rejects(call(await getFetch({ compactModel })), /direct provider\/model/);
    }
    assert.equal(inferences.length + summaries.length, 0);
  } else if (scenario === "missing-credential") {
    rmSync(join(root, ".codex/config.toml"));
    const hooks = await getHooks();
    assert.equal((await hooks.auth.methods[0].authorize()).type, "failed");
    assert.equal((await call((await hooks.auth.loader()).fetch, short)).status, 503);
    assert.equal(inferences.length + summaries.length, 0);
  } else if (scenario === "missing-upstream") {
    rmSync(join(root, ".config", "magpie", "providers.json"));
    const res = await call(await getFetch(), short);
    assert.equal(res.status, 503);
    assert((await res.text()).includes("providers.json"));
    assert.equal(inferences.length + summaries.length, 0);
  } else if (scenario === "provider-options") {
    // An edited direct hook allowlist must never disable the provider guard.
    assert.equal((await call(await getFetch({ providers: [] }))).status, 200);
    assert.equal(summaries.length, 1);
    for (const options of [{ compactTimeoutMs: 0 }, { turnCap: 10 }, { gatewayUrl: "file:///tmp" }]) {
      await assert.rejects(call(await getFetch(options)), /limits|gatewayUrl/);
    }
  } else if (scenario === "group-bypass") {
    for (const model of ["casa/gpt-6.2-sol", "group/gpt-6.2-sol", "group/gpt-6.2-astra", "guarded-xingchi/gpt-6.1-sol"]) {
      const body = { ...long, model };
      assert.equal(await hook(body, { options: {}, session: "s" }), undefined);
      let rejected = false;
      guard(body, { options: {}, reject() { rejected = true; } });
      assert.equal(rejected, false, "the outer casa/group attempt must not be compacted or rejected");
    }
    assert.equal(inferences.length + summaries.length, 0);
  } else if (scenario === "multi-slice-sticky-fallback") {
    const huge = { ...long, input: [user("sticky fallback task"), ...rounds(260)] };
    summaryFetch = (r) => r.parsed.model === "summary/primary"
      ? new Response("primary unavailable", { status: 503 })
      : summary("fallback handled slice");
    const res = await call(await getFetch({
      compactModel: "summary/primary",
      fallbackEnabled: true,
      fallbackModel: "summary/fallback",
      compactTimeoutMs: 2000,
      primaryAttemptTimeoutMs: 500,
      fallbackAttemptTimeoutMs: 500,
    }), huge);
    assert.equal(res.status, 200);
    assert.deepEqual(
      summaries.map((r) => r.parsed.model),
      ["summary/primary", "summary/fallback", "summary/fallback", "summary/fallback"],
      "after primary fails on slice 1, subsequent slices in the same job must stick to fallback",
    );
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(Object.values(state.sessions)[0].quality, "model");
    assert.equal(Object.values(state.sessions)[0].generatedBy, "summary/fallback");
  } else if (scenario === "multi-slice-tight-budget") {
    const waitWithSignal = (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      const onAbort = () => { clearTimeout(t); reject(signal.reason); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const huge = { ...long, input: [user("tight budget task"), ...rounds(260)] };
    let primaryCalls = 0;
    summaryFetch = async (r) => {
      if (r.parsed.model === "summary/primary") {
        primaryCalls++;
        await waitWithSignal(primaryCalls === 1 ? 380 : 240, r.signal);
        return summary(`primary slice ${primaryCalls}`);
      }
      // Needs 230ms: would time out if remaining ~380ms were split 50/50,
      // but succeeds when given the full remaining budget directly.
      await waitWithSignal(230, r.signal);
      return summary("fallback tight-budget slice");
    };
    const res = await call(await getFetch({
      compactModel: "summary/primary",
      fallbackEnabled: true,
      fallbackModel: "summary/fallback",
      compactTimeoutMs: 1000,
      primaryAttemptTimeoutMs: 650,
      fallbackAttemptTimeoutMs: 450,
    }), huge);
    assert.equal(res.status, 200);
    assert.deepEqual(
      summaries.map((r) => r.parsed.model),
      ["summary/primary", "summary/primary", "summary/fallback"],
      "slice 3 with tight remaining budget must skip primary and give full budget to fallback",
    );
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(Object.values(state.sessions)[0].quality, "model");
    assert.equal(Object.values(state.sessions)[0].generatedBy, "summary/fallback");
  } else if (scenario === "multi-target-byte-cap") {
    mkdirSync(join(root, ".config", "magpie", "icons"), { recursive: true });
    writeFileSync(join(root, ".config", "magpie", "icons", "freegg.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
    writeFileSync(join(root, ".config", "magpie", "providers.json"), JSON.stringify({
      providers: [
        { id: "xingchi", responses: "https://upstream.fixture.test/v1", key: "fixture-xingchi-key", models: ["gpt-6.1-sol"] },
        { id: "freegg", name: "FreeGG", icon: "file:freegg.svg", responses: "https://freegg.fixture.test/v1", key: "fixture-freegg-key", headers: { "X-Custom": "yes" } },
      ],
    }));
    const freeggInferences = [];
    const freeggSummaries = [];
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      if (String(url) === "https://freegg.fixture.test/v1/models") {
        assert.equal(headers.get("authorization"), "Bearer fixture-freegg-key");
        return Response.json({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.2-sol" }] });
      }
      const body = JSON.parse(init.body);
      if (body.input.some((it) => it.type === "compaction_trigger")) {
        assert.equal(url, "http://127.0.0.1:3425/v1/responses");
        freeggSummaries.push(body);
        return summary("compact byte-capped freegg history");
      }
      // fork.2: inference goes through Magpie gateway with provider-qualified model.
      assert.equal(url, "http://127.0.0.1:3425/v1/responses");
      assert.equal(headers.get("authorization"), "Bearer fixture-gateway-key");
      // fork.2: upstream.headers (x-custom) no longer applied; gateway forwards.
      assert.equal(body.model, "freegg/gpt-6.2-sol");
      assert(Buffer.byteLength(init.body, "utf8") < 24000, "folded payload must stay below freegg byte cap");
      freeggInferences.push(body);
      return upstream();
    };
    const opts = {
      compactTimeoutMs: 1000,
      targets: {
        freegg: {
          enabled: true,
          userThreshold: 0,
          userCap: 0,
          turnThreshold: 0,
          turnCap: 0,
          bodyBytesThreshold: 18000,
          bodyBytesCap: 24000,
          keepRecentUsers: 1,
          keepRecentTurns: 2,
          compactModel: "workbuddy/deepseek-v4.1-flash",
        },
      },
    };
    const hooks = await createGuardedProvider("freegg", {}, opts);
    assert(hooks.auth.icon?.startsWith("data:image/svg+xml;base64,"), "guarded provider must inherit upstream file icon");
    const discovered = await hooks.models({ models: {} }, {});
    assert(discovered["gpt-6.2-sol"], "dynamic models hook must discover upstream /models when providers.json omits models");
    const fetcher = (await hooks.auth.loader()).fetch;
    const fatTool = (i) => [
      { type: "function_call", name: "dump", call_id: `fat_${i}`, arguments: "{}" },
      { type: "function_call_output", call_id: `fat_${i}`, output: "X".repeat(6000) },
    ];
    const fatReq = { model: "guarded-freegg/gpt-6.2-sol", stream: true, input: [user("big payload"), ...fatTool(0), ...fatTool(1), ...fatTool(2), ...fatTool(3), ...fatTool(4)] };
    const res = await fetcher("turn-guard://freegg/v1/responses", {
      method: "POST", headers: { "x-turn-guard-session": "freegg-sess" }, body: JSON.stringify(fatReq),
    });
    assert.equal(res.status, 200);
    assert(freeggSummaries.length >= 1, "byte-cap threshold must trigger compaction even with 1 user and 5 turns");
    assert.equal(freeggInferences.length, 1);
  } else if (scenario === "dynamic-entry-exports") {
    writeFileSync(join(root, ".config", "magpie", "plugins.json"), JSON.stringify({
      plugins: [{
        spec: pluginDir,
        options: {
          targets: {
            xingchi: { enabled: true },
            freegg: { enabled: true },
            casa: { enabled: false },
          },
        },
      }],
    }));
    const mod = await import(pathToFileURL(join(pluginDir, "turn-guard.entry.cjs")).href);
    const exported = Object.entries(mod).filter(([k, v]) => k !== "default" && typeof v === "function").map(([k]) => k).sort();
    assert.deepEqual(exported, ["guard_freegg", "guard_xingchi"]);
    const pFreegg = await mod.guard_freegg({}, {});
    const pXingchi = await mod.guard_xingchi({}, {});
    assert.equal(pFreegg.auth.provider, "guarded-freegg");
    assert.equal(pXingchi.auth.provider, "guarded-xingchi");
  }
  console.log(`PASS provider/${scenario} (${summaries.length} summaries, ${inferences.length} inferences)`);
}
