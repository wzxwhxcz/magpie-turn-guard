(async () => {
  const $ = (id) => document.getElementById(id);
  const el = {
    picker: $("tg-picker"),
    providerSelect: $("tg-provider-select"),
    chips: $("tg-enabled-chips"),
    title: $("tg-title"),
    badge: $("tg-badge"),
    sub: $("tg-sub"),
    body: $("tg-body"),
    enabled: $("tg-enabled"),
    userThreshold: $("tg-user-threshold"),
    userCap: $("tg-user-cap"),
    turnThreshold: $("tg-turn-threshold"),
    turnCap: $("tg-turn-cap"),
    bytesThreshold: $("tg-bytes-threshold"),
    bytesCap: $("tg-bytes-cap"),
    keepUsers: $("tg-keep-users"),
    keepTurns: $("tg-keep-turns"),
    models: $("tg-models"),
    compactModel: $("tg-compact-model"),
    fallbackEnabled: $("tg-fallback-enabled"),
    fallbackModel: $("tg-fallback-model"),
    localEnabled: $("tg-local-enabled"),
    reasoning: $("tg-reasoning"),
    primarySec: $("tg-primary-sec"),
    fallbackSec: $("tg-fallback-sec"),
    totalSec: $("tg-total-sec"),
    status: $("tg-status"),
    reset: $("tg-reset"),
    save: $("tg-save"),
  };

  const DEFAULTS = {
    userThreshold: 18,
    userCap: 20,
    turnThreshold: 90,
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
  };

  let options = {};
  let providersList = [];
  let lockedContext = false;
  let rawId = "";
  let targetId = "";
  let guardedId = "";
  let loaded = false;

  function setStatus(text, isError = false) {
    el.status.textContent = text;
    el.status.classList.toggle("error", isError);
    el.status.setAttribute("role", isError ? "alert" : "status");
  }

  function isReserved(id) {
    return !id || id.includes("..") || ["group", "auto", "magpie"].includes(id) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id);
  }

  function normalizeTargetId(id) {
    const s = typeof id === "string" ? id.trim() : "";
    return s.startsWith("guarded-") ? s.slice("guarded-".length) : s;
  }

  function validateModel(label, value) {
    if (!value) return;
    if (!/^[^/\s]+\/[^\s]+$/.test(value)) {
      throw new Error(`${label}必须为 provider/model 格式`);
    }
    const prefix = value.split("/")[0];
    if (["group", "auto"].includes(prefix) || prefix.startsWith("guarded-")) {
      throw new Error(`${label}必须填写直连 provider/model，不能填路由组或 guarded-*`);
    }
  }

  function optionalNonNegInt(input, label) {
    const s = input.value.trim();
    if (s === "") return undefined;
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${label}必须为非负整数`);
    return n;
  }

  function optionalPosInt(input, label, min, max) {
    const s = input.value.trim();
    if (s === "") return undefined;
    const n = Number(s);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new Error(`${label}应为 ${min} 到 ${max} 之间的整数`);
    }
    return n;
  }

  function triBool(select) {
    if (select.value === "true") return true;
    if (select.value === "false") return false;
    return undefined;
  }

  function isTargetEnabled(id) {
    const cfg = (options.targets && typeof options.targets === "object" && !Array.isArray(options.targets))
      ? options.targets[id]
      : null;
    return cfg ? cfg.enabled === true : (Array.isArray(options.providers) && options.providers.includes(id));
  }

  function providerDisplayName(id) {
    const hit = providersList.find((p) => p.id === id);
    return hit && hit.name && hit.name !== id ? `${hit.name} (${id})` : id;
  }

  function renderPicker() {
    if (lockedContext) {
      el.picker.hidden = true;
      return;
    }
    el.picker.hidden = false;
    const ids = new Map();
    for (const p of providersList) {
      const tid = normalizeTargetId(p.id);
      if (isReserved(tid)) continue;
      if (!ids.has(tid)) ids.set(tid, p.name && p.name !== tid && !p.id.startsWith("guarded-") ? `${p.name} (${tid})` : tid);
    }
    if (options.targets && typeof options.targets === "object") {
      for (const tid of Object.keys(options.targets)) {
        if (!isReserved(tid) && !ids.has(tid)) ids.set(tid, tid);
      }
    }
    if (targetId && !isReserved(targetId) && !ids.has(targetId)) {
      ids.set(targetId, targetId);
    }
    const sorted = [...ids.entries()].sort((a, b) => {
      const ae = isTargetEnabled(a[0]) ? 0 : 1;
      const be = isTargetEnabled(b[0]) ? 0 : 1;
      return ae - be || a[0].localeCompare(b[0]);
    });
    el.providerSelect.replaceChildren();
    for (const [id, label] of sorted) {
      const mark = isTargetEnabled(id) ? "✓ " : "";
      el.providerSelect.add(new Option(`${mark}${label}`, id));
    }
    if (!targetId && sorted.length) {
      targetId = sorted[0][0];
      rawId = targetId;
      guardedId = `guarded-${targetId}`;
    }
    if (targetId) el.providerSelect.value = targetId;

    const enabledIds = sorted.filter(([id]) => isTargetEnabled(id)).map(([id]) => id);
    el.chips.replaceChildren();
    if (enabledIds.length) {
      for (const id of enabledIds) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tg-chip" + (id === targetId ? " active" : "");
        btn.textContent = `guarded-${id}`;
        btn.addEventListener("click", () => selectTarget(id));
        el.chips.append(btn);
      }
    } else {
      const note = document.createElement("span");
      note.className = "tg-muted";
      note.textContent = "尚未开启任何中转站保护。";
      el.chips.append(note);
    }
  }

  function syncVisualState() {
    const on = el.enabled.checked;
    el.body.classList.toggle("disabled", !on);
    el.badge.textContent = on ? `已启用 · ${guardedId}` : "未启用";
    el.badge.classList.toggle("on", on);
  }

  function render() {
    renderPicker();
    if (isReserved(targetId)) {
      el.badge.textContent = "无可用 Provider";
      el.sub.textContent = "请先在 Magpie 的 Providers 中添加中转站。";
      el.body.style.display = "none";
      el.enabled.disabled = true;
      el.save.disabled = true;
      el.reset.disabled = true;
      return;
    }
    el.body.style.display = "";
    el.enabled.disabled = false;
    el.save.disabled = !loaded;
    el.reset.disabled = !loaded;

    const label = providerDisplayName(targetId);
    el.title.textContent = "Turn Guard · 自动压缩保护";
    el.sub.textContent = rawId.startsWith("guarded-")
      ? `正在编辑 ${label} 的压缩保护规则（当前入口：${rawId}，直连上游，无双倍计费）。`
      : `为 ${label} 生成直连上游的 ${guardedId} 保护入口，仅在路由组选中时触发压缩。`;

    const global = { ...DEFAULTS, ...options };
    const cfg = (options.targets && typeof options.targets === "object" && !Array.isArray(options.targets))
      ? options.targets[targetId]
      : null;

    el.enabled.checked = isTargetEnabled(targetId);
    el.userThreshold.placeholder = `全局默认 ${global.userThreshold}`;
    el.userCap.placeholder = `全局默认 ${global.userCap}`;
    el.turnThreshold.placeholder = `全局默认 ${global.turnThreshold}`;
    el.turnCap.placeholder = `全局默认 ${global.turnCap}`;
    el.bytesThreshold.placeholder = global.bodyBytesThreshold > 0 ? `全局默认 ${Math.round(global.bodyBytesThreshold / 1024)}` : "0 = 不限制";
    el.bytesCap.placeholder = global.bodyBytesCap > 0 ? `全局默认 ${Math.round(global.bodyBytesCap / 1024)}` : "0 = 不限制";
    el.keepUsers.placeholder = `全局默认 ${global.keepRecentUsers}`;
    el.keepTurns.placeholder = `全局默认 ${global.keepRecentTurns}`;
    el.compactModel.placeholder = global.compactModel ? `全局默认 ${global.compactModel}` : "留空 = 跟随当前执行模型";
    el.fallbackModel.placeholder = global.fallbackModel ? `全局默认 ${global.fallbackModel}` : "例如：workbuddy/deepseek-v4.1-flash";
    el.primarySec.placeholder = `全局默认 ${Math.round(global.primaryAttemptTimeoutMs / 1000)}`;
    el.fallbackSec.placeholder = `全局默认 ${Math.round(global.fallbackAttemptTimeoutMs / 1000)}`;
    el.totalSec.placeholder = `全局默认 ${Math.round(global.compactTimeoutMs / 1000)}`;

    el.userThreshold.value = cfg && cfg.userThreshold !== undefined ? String(cfg.userThreshold) : "";
    el.userCap.value = cfg && cfg.userCap !== undefined ? String(cfg.userCap) : "";
    el.turnThreshold.value = cfg && cfg.turnThreshold !== undefined ? String(cfg.turnThreshold) : "";
    el.turnCap.value = cfg && cfg.turnCap !== undefined ? String(cfg.turnCap) : "";
    el.bytesThreshold.value = cfg && cfg.bodyBytesThreshold !== undefined ? String(Math.round(cfg.bodyBytesThreshold / 1024)) : "";
    el.bytesCap.value = cfg && cfg.bodyBytesCap !== undefined ? String(Math.round(cfg.bodyBytesCap / 1024)) : "";
    el.keepUsers.value = cfg && cfg.keepRecentUsers !== undefined ? String(cfg.keepRecentUsers) : "";
    el.keepTurns.value = cfg && cfg.keepRecentTurns !== undefined ? String(cfg.keepRecentTurns) : "";
    el.models.value = cfg && Array.isArray(cfg.models) ? cfg.models.join(", ") : (cfg && typeof cfg.models === "string" ? cfg.models : "");
    el.compactModel.value = cfg && typeof cfg.compactModel === "string" ? cfg.compactModel : "";
    el.fallbackEnabled.value = cfg && typeof cfg.fallbackEnabled === "boolean" ? String(cfg.fallbackEnabled) : "";
    el.fallbackModel.value = cfg && typeof cfg.fallbackModel === "string" ? cfg.fallbackModel : "";
    el.localEnabled.value = cfg && typeof cfg.localFallbackEnabled === "boolean" ? String(cfg.localFallbackEnabled) : "";
    el.reasoning.value = cfg && typeof cfg.compactReasoningEffort === "string" ? cfg.compactReasoningEffort : "";
    el.primarySec.value = cfg && cfg.primaryAttemptTimeoutMs !== undefined ? String(Math.round(cfg.primaryAttemptTimeoutMs / 1000)) : "";
    el.fallbackSec.value = cfg && cfg.fallbackAttemptTimeoutMs !== undefined ? String(Math.round(cfg.fallbackAttemptTimeoutMs / 1000)) : "";
    el.totalSec.value = cfg && cfg.compactTimeoutMs !== undefined ? String(Math.round(cfg.compactTimeoutMs / 1000)) : "";

    syncVisualState();
  }

  function selectTarget(nextRawId) {
    const tid = normalizeTargetId(nextRawId);
    if (isReserved(tid)) return;
    rawId = nextRawId;
    targetId = tid;
    guardedId = `guarded-${tid}`;
    render();
    setStatus(`已切换至 ${providerDisplayName(tid)}。`);
  }

  function buildTargetEntry() {
    const entry = { enabled: el.enabled.checked };
    const put = (k, v) => { if (v !== undefined) entry[k] = v; };

    put("userThreshold", optionalNonNegInt(el.userThreshold, "用户消息触发阈值"));
    put("userCap", optionalNonNegInt(el.userCap, "用户消息硬上限"));
    put("turnThreshold", optionalNonNegInt(el.turnThreshold, "模型回合触发阈值"));
    put("turnCap", optionalNonNegInt(el.turnCap, "模型回合硬上限"));

    const bThrKB = optionalNonNegInt(el.bytesThreshold, "请求体触发阈值");
    const bCapKB = optionalNonNegInt(el.bytesCap, "请求体硬上限");
    if (bThrKB !== undefined) entry.bodyBytesThreshold = bThrKB * 1024;
    if (bCapKB !== undefined) entry.bodyBytesCap = bCapKB * 1024;

    put("keepRecentUsers", optionalPosInt(el.keepUsers, "保留最近用户消息", 1, 100));
    put("keepRecentTurns", optionalPosInt(el.keepTurns, "保留最近模型回合", 1, 1000));

    const modelsRaw = el.models.value.trim();
    if (modelsRaw) {
      entry.models = [...new Set(modelsRaw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
    }

    const cm = el.compactModel.value.trim();
    if (cm) {
      validateModel("主摘要模型", cm);
      entry.compactModel = cm;
    }
    const fe = triBool(el.fallbackEnabled);
    if (fe !== undefined) entry.fallbackEnabled = fe;
    const fm = el.fallbackModel.value.trim();
    if (fm) {
      validateModel("备用摘要模型", fm);
      entry.fallbackModel = fm;
    }
    const le = triBool(el.localEnabled);
    if (le !== undefined) entry.localFallbackEnabled = le;
    if (el.reasoning.value) entry.compactReasoningEffort = el.reasoning.value;

    const pSec = optionalPosInt(el.primarySec, "主模型单次上限", 5, 240);
    const fSec = optionalPosInt(el.fallbackSec, "备用模型单次上限", 5, 240);
    const tSec = optionalPosInt(el.totalSec, "整次压缩总上限", 10, 600);
    if (pSec !== undefined) entry.primaryAttemptTimeoutMs = pSec * 1000;
    if (fSec !== undefined) entry.fallbackAttemptTimeoutMs = fSec * 1000;
    if (tSec !== undefined) entry.compactTimeoutMs = tSec * 1000;

    if (entry.enabled) {
      const eff = { ...DEFAULTS, ...options, ...entry };
      const uOn = eff.userCap > 0 || eff.userThreshold > 0;
      const tOn = eff.turnCap > 0 || eff.turnThreshold > 0;
      const bOn = eff.bodyBytesCap > 0 || eff.bodyBytesThreshold > 0;
      if (!uOn && !tOn && !bOn) throw new Error("启用保护时至少需要开启一种限制（用户消息、模型回合或请求体大小）");
      if (uOn && (eff.userCap < 4 || eff.userThreshold <= 0 || eff.userThreshold >= eff.userCap || eff.keepRecentUsers >= eff.userCap - 2)) {
        throw new Error("用户消息阈值需小于硬上限（上限 >= 4 且保留消息数留足空间）");
      }
      if (tOn && (eff.turnCap < 6 || eff.turnThreshold <= 0 || eff.turnThreshold >= eff.turnCap || eff.keepRecentTurns >= eff.turnCap - 1)) {
        throw new Error("模型回合阈值需小于硬上限（上限 >= 6 且保留回合数留足空间）");
      }
      if (bOn && (eff.bodyBytesCap < 16384 || eff.bodyBytesThreshold <= 0 || eff.bodyBytesThreshold >= eff.bodyBytesCap)) {
        throw new Error("请求体硬上限至少 16 KB，且触发阈值需小于硬上限");
      }
      if (eff.fallbackEnabled && !eff.fallbackModel) {
        throw new Error("开启备用摘要模型前请填写备用模型");
      }
      if (eff.fallbackEnabled && eff.compactModel && eff.fallbackModel === eff.compactModel) {
        throw new Error("主摘要模型与备用摘要模型不能相同");
      }
    }
    return entry;
  }

  function buildNextOptions(entryOrNull) {
    const prevTargets = (options.targets && typeof options.targets === "object" && !Array.isArray(options.targets))
      ? { ...options.targets }
      : {};
    if (Object.keys(prevTargets).length === 0 && Array.isArray(options.providers)) {
      for (const pid of options.providers) {
        if (pid && !isReserved(pid) && !pid.startsWith("guarded-")) {
          prevTargets[pid] = { enabled: true };
        }
      }
    }
    if (entryOrNull === null) {
      delete prevTargets[targetId];
    } else {
      prevTargets[targetId] = entryOrNull;
    }
    const nextProviders = Object.entries(prevTargets)
      .filter(([, v]) => v && v.enabled === true)
      .map(([k]) => k)
      .sort();
    return {
      ...options,
      providers: nextProviders,
      targets: prevTargets,
    };
  }

  el.enabled.addEventListener("change", syncVisualState);
  el.providerSelect.addEventListener("change", () => selectTarget(el.providerSelect.value));

  el.save.addEventListener("click", async () => {
    if (!loaded || isReserved(targetId)) return;
    el.save.disabled = true;
    el.reset.disabled = true;
    try {
      const wasEnabled = isTargetEnabled(targetId);
      const entry = buildTargetEntry();
      const next = buildNextOptions(entry);
      options = (await magpie.options.set(next)) || next;
      render();
      if (entry.enabled && !wasEnabled) {
        setStatus(`已保存并重载插件。首次启用请点 Providers 页面「+ 添加供应商」找到 ${targetId} · Turn Guard 完成一键免密启用（或运行 magpie plugin login ${guardedId} --no-open），再加入路由组。`);
      } else if (entry.enabled) {
        setStatus(`已保存 ${targetId} 的压缩规则，插件正在应用（入口：${guardedId}）。`);
      } else {
        setStatus(`已关闭 ${targetId} 的压缩保护，插件正在重载。`);
      }
    } catch (err) {
      setStatus(err?.message || "保存失败", true);
    } finally {
      el.save.disabled = false;
      el.reset.disabled = false;
    }
  });

  el.reset.addEventListener("click", async () => {
    if (!loaded || isReserved(targetId)) return;
    el.save.disabled = true;
    el.reset.disabled = true;
    try {
      const next = buildNextOptions(null);
      options = (await magpie.options.set(next)) || next;
      render();
      setStatus(`已清除 ${targetId} 的自定义规则并关闭保护。`);
    } catch (err) {
      setStatus(err?.message || "重置失败", true);
    } finally {
      el.save.disabled = false;
      el.reset.disabled = false;
    }
  });

  if (typeof magpie.onAction === "function") {
    magpie.onAction((action) => {
      const id = action?.provider?.id;
      if (id) selectTarget(id);
    });
  }

  el.save.disabled = true;
  el.reset.disabled = true;
  try {
    await magpie.ready;
    options = (await magpie.options.get()) || {};
    const prov = magpie.context?.provider;
    if (prov && typeof prov.id === "string" && prov.id.trim()) {
      lockedContext = true;
      rawId = prov.id.trim();
      targetId = normalizeTargetId(rawId);
      guardedId = targetId ? `guarded-${targetId}` : "";
      providersList = [{ id: targetId, name: prov.name || targetId }];
    } else {
      lockedContext = false;
      try {
        const rows = await magpie.read("providers:list");
        if (Array.isArray(rows)) providersList = rows;
      } catch {}
    }
    loaded = true;
    render();
    setStatus("已加载配置。");
  } catch (err) {
    el.badge.textContent = "加载失败";
    setStatus(`读取配置失败：${err?.message || err}`, true);
  }
})();
