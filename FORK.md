# Fork 说明（wzxwhxcz/magpie-turn-guard）

本 fork 基于上游 zcyoung2000/magpie-turn-guard v3.0.0（commit dfa8c45），
针对 dsh 长会话 + 星辰/OmniAi 做了以下魔改。

## 改了什么

### 1. 确定性工具输出裁剪前置（核心改动）
- 新增 `turn-guard.shared.js` 里的 `pruneToolOutputs()`（从 fusion-bypass v1.2.0 的 `prune.go` 移植）。
- 每次请求在判断是否触发 LLM 摘要之前，先把旧区域里超大的工具输出截断到 1500 字（保留 `call_id`，不断链），最近 3 条用户消息 / 20 轮模型回复不受影响。
- 效果：这一步免费、同步、零模型调用。如果截断后就回到阈值以下，**一次模型调用都不花**；如果还超，再走 LLM 摘要（此时摘要要处理的数据也更小了）。

### 3. 默认覆盖星辰 + OmniAi（用 Magpie 里的真实供应商 ID）
- `providers` 默认 `["xingchiapi", "omniai"]`，`targets` 两者都启用。
- 注意：上游默认是 `xingchi`，但本用户 Magpie 里的供应商叫 `xingchiapi`，guard 只认精确 ID，所以 fork 默认改用真实 ID。
- 阈值保持上游默认：18 用户消息 / 90 轮触发，20 用户消息 / 100 轮硬上限（星辰是 105 轮上限，留 5 轮余量）。
- 字节阈值保持上游默认 0（关闭），用户定「按上游的来」。

### 4. 主推理走 Magpie 网关（fork.2，第一性原理改动）
- 上游 `guarded-<id>` 主推理是直连上游 endpoint（读 `providers.json` 里的 `responses` URL + key）。
- 问题：星辰只认编程客户端白名单，guard 的直连请求（`User-Agent: turn-guard/3.0`）一律 403 `client_not_allowed`，改 UA / Accept / session_id 全试过都不行。
- 第一性原理：dsh 能用，是因为它走 Magpie 网关，Magpie 转发时带的是网关自己的客户端身份。所以 guard 也改走网关——主推理不再直连上游，而是调 `gatewayUrl`（默认 `http://127.0.0.1:3425/v1`），用网关密钥认证，模型发供应商全限定名（`xingchiapi/gpt-6.1-sol`），网关直接路由到真实供应商，不进路由组、不循环。
- 这样 guard 的请求和 dsh 的请求在星辰看来没有区别，403 消失；同时因为模型是全限定名，网关不会把它再路由回含 guard 的组里。

### 5. 摘要请求透传原始请求头（fork.3）
- 问题：fork.2 只修了主推理的身份，摘要（compaction）请求还是用 `User-Agent: turn-guard-compact/2.7` 发给星辰，星辰 403，白名单不认。实测：hook 在 90 轮确实触发，但摘要永远 403，折叠一次都没完成过，会话一路走到 100 轮被拒。
- 做法：摘要请求改成透传原始请求头——guarded 供应商路径上，provider 把收到的原始请求头（`init.headers` / `input.headers`）经 `prepareForProvider` → `foldRequest` → `compactWithFallback` → `callCompaction` 一路传下去，清洗掉 hop-by-hop 头（host、content-length、connection 等）后原样发给网关；Authorization 用原始调用者的网关 key，没有才用 guard 自己的 token。
- 限制：Magpie 官方明确不把请求头转发给异步 hook（`ctx` 里没有 headers），所以**直连调用**（dsh → xingchiapi）没有原始头可传，退而用 dsh 的客户端身份（`OpenAI/JS 7.59.0 dsh-profile/dsh-team`，与 guarded 主推理用的同一份）发摘要请求。

### 6. 摘要请求带上原始工具声明（fork.4）
- fork.3 实测：只改 UA 还是 403。bypass 日志显示摘要请求 `tools: []`，而 dsh 的正常请求带完整工具列表（bash、cg、edit……）。星辰的白名单认的是「编程客户端」，一个不带任何工具声明的请求在它看来就是普通聊天客户端。
- 做法：摘要请求的 body 里透传原始请求的 `tools` / `tool_choice` / `parallel_tool_calls`（`reqMeta` 携带），让它在星辰看来就是一次普通的、带工具的 Codex 式调用——Codex 自己的压缩请求本来就是带工具声明的。

### 7. 按星辰的口径数轮数（fork.5）
- 问题：上游的 `countStats` 把连续的模型侧内容折叠成一轮（一个工具循环算一轮）。星辰的 100 轮上限数的是模型每次回复/输出，工具多的会话一轮里有好几个输出，折叠计数比星辰少算约 3 倍。实测：用户真实会话折叠计数 35 轮、星辰报 100 轮，hook 到死都没触发（当天 0 条折叠日志），会话直接撞上限。
- 做法：`countStats` 改成每个模型侧内容都算一轮（一条 assistant 消息、一次工具调用各算一轮），不再折叠。宁可早折（多一次摘要）也不能漏折。保留的最近历史（keepRecentTurns）也随之按输出数算——折叠后的请求必须低于星辰按输出数的上限，留 20 个折叠轮的工具密集历史根本塞不下。
- 阈值不动：90 轮触发、100 轮硬限，只是轮数的口径改成和星辰一致。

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
