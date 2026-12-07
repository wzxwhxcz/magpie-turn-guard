# Fork 说明（wzxwhxcz/magpie-turn-guard）

本 fork 基于上游 zcyoung2000/magpie-turn-guard v3.0.0（commit dfa8c45），
针对 dsh 长会话 + 星辰/OmniAi 做了以下魔改。

## 改了什么

### 1. 确定性工具输出裁剪前置（核心改动）
- 新增 `turn-guard.shared.js` 里的 `pruneToolOutputs()`（从 fusion-bypass v1.2.0 的 `prune.go` 移植）。
- 每次请求在判断是否触发 LLM 摘要之前，先把旧区域里超大的工具输出截断到 1500 字（保留 `call_id`，不断链），最近 3 条用户消息 / 20 轮模型回复不受影响。
- 效果：这一步免费、同步、零模型调用。如果截断后就回到阈值以下，**一次模型调用都不花**；如果还超，再走 LLM 摘要（此时摘要要处理的数据也更小了）。

### 2. 打开字节数阈值
- 上游默认 `bodyBytesThreshold` / `bodyBytesCap` 都是 0（关闭）。
- 本 fork 默认开：400KB 触发折叠、512KB 硬上限。补上字节这个维度（fusion-bypass 的 `compactBytes` 同款思路）。

### 3. 默认覆盖星辰 + OmniAi
- `providers` 默认 `["xingchi", "omniai"]`，`targets` 两者都启用。
- 阈值保持上游默认：18 用户消息 / 90 轮触发，20 用户消息 / 100 轮硬上限（星辰是 105 轮上限，留 5 轮余量）。

### 4. 上游不变的部分
- LLM 摘要流程（compaction_trigger → Magpie → Codex 官方压缩提示 → 摘要拼回）。
- 增量折叠（折叠边界缓存，摘要复用，不每次重算）。
- 异步后台任务、切片压缩、guarded-<id> 供应商、同步 503 最终检查。

## 为什么这样改

- fusion-bypass 的裁剪救不了已经满 105 轮的会话（删掉的只是子集，网关还认得是原来那个会话）。
- 只有语义摘要能换会话身份、重置网关计数器。
- 但摘要要花模型调用，所以先用免费的确定性裁剪把能省的省掉，只在真正需要时才调模型。这是「判断裁剪、摘要旧的、原样发新的」三层结构。
- bypass 退役：本 fork 上线后，fusion-bypass 从链路里撤掉（Magpie → 上游，不再经过 bypass）。

## 链路

```
dsh → Magpie（turn-guard 插件：裁剪 → 判断 → 摘要 → 拼接）→ 星辰/OmniAi
```

## 待验证（Magpie 迁移完成后）

- dsh 会话 ID 是否能对上增量折叠状态。
- 长会话（100+ 轮）端到端：摘要是否生效、网关是否放行。
- 摘要失败/超时的回退路径。
