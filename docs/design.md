# OpenCode Sentinel 设计方案 v4

状态：已迁移到 OpenCode 并实现  
基准：OpenCode 1.19.x（V1 插件 API）  
日期：2026-12-10

> 本文档描述 `opencode-sentinel` 在 OpenCode 1.19.x V1 插件 API 上的设计与实现。
> §2 给出决策点与 OpenCode 生命周期的映射；其后章节覆盖决策语义、证据脱敏、失败矩阵与测试策略。

## 1. 目标与边界

`opencode-sentinel` 是一个 OpenCode 插件，在 V1 插件钩子上实现四个决策点：

1. `plan_strategy`：当前任务是否需要只读规划阶段；
2. `tier`：当前任务应使用哪个思考强度档位（映射到当前模型的 `variant`，不切换模型）；
3. `permission.action`：当前工具调用应放行、询问还是阻止；
4. `outcome`：当前交付物应结束、纠正还是重新规划。

插件不修改 OpenCode 源码，不启动守护进程，也不建立 IPC。TypeScript 源码由 OpenCode
（Bun）直接加载。运行时只使用 Node 标准能力和 `@opencode-ai/plugin`；决策状态按
session 保存在内存，V1 API 没有存储钩子，server 重启后状态丢失。

项目结构：

```text
opencode-sentinel/
├── index.ts                # OpenCode 插件入口与钩子编排
├── src/
│   ├── client.ts           # JEV HTTP 客户端与响应校验
│   ├── config.ts           # 环境变量、开关与日志路径
│   ├── evidence.ts         # 证据构造、截断和脱敏
│   ├── log.ts              # 每会话 JSONL 日志
│   ├── outcome.ts          # 计划/执行结果校验与纠正预算
│   ├── permission.ts       # 工具权限裁决
│   ├── questions.ts        # 四类 JEV 问题
│   ├── route.ts            # 规划策略与模型路由
│   ├── state.ts            # 任务状态
│   └── stats.ts            # 决策日志统计与 `/jev stats` 文本
├── test/                   # 单元测试与插件接线测试
└── docs/design.md          # 本设计
```

## 2. 决策点与 OpenCode 生命周期

| 决策 | OpenCode V1 钩子 | 行为 |
|---|---|---|
| `plan_strategy` + `tier` | `"chat.message"` + `"chat.params"` | 一次 JEV 请求同时回答两题；设置任务阶段并按档位记录 `variant`；`chat.params` 将 variant 选项合并进模型请求（模型不变） |
| 只读规划阶段 | `"chat.message"` + `"tool.execute.before"` | 向 `output.message.system` 注入只读指令、在 `message.tools` 标记禁用；由 `tool.execute.before` 强制拦截 |
| `plan_ask_execute` 用户确认 | `"chat.message"` | 计划通过后发送 `[jev plan]` 询问；解析下一条用户消息为执行 / 重新规划 / 结束，不重新调用路由 |
| `permission.action` | `"tool.execute.before"`（辅以 `"permission.ask"`） | 阶段门、确定性规则、JEV 裁决；`ask` 交给宿主原生提示 |
| `outcome` | `event` → `"session.idle"` | 校验计划或最终交付物；用 `client.session.prompt()` 注入纠正并续跑 |
| `tool_review` | `"tool.execute.after"` | 对失败/可疑工具结果给出下一步指引并追加到输出（见 §15.1） |
| 压缩检查点 | `"experimental.session.compacting"` | 向压缩上下文追加治理检查点（见 §15.2） |
| 状态 | 内存 `Map<sessionID, SessionRuntime>` | V1 无存储钩子，server 重启后从头开始 |

核心生命周期事实：

- `chat.message` 在用户消息落库前触发，可以直接改写 `output.message` 的 `variant`、`system`
  和 `tools`；`runLoop` 之后从数据库读到的 `lastUser` 就是改写后的结果。档位通过任务的
  `variant` 传递思考强度，不改变 `model`，只作用于这一轮，不需要会话级切换。
- OpenCode 1.19.x 不会自动把 `chat.message` 写入的 `variant` 转成请求参数，因此插件另外实现
  `chat.params`：按当前任务的 `variant` 找到 `input.model.variants[variant]` 选项片段
  （如 DeepSeek 的 `{ reasoningEffort: "low" | "high" | "max" }`）并合并进 `output.options`。
  模型目录没有 `variants` 时回退设置 `output.options.reasoningEffort = variant`；模型目录
  有 `variants` 但不含目标 variant 时不修改选项。`chat.params` 每次模型请求都会触发，所以
  同一任务内的多步工具循环也保持相同思考强度。
- `runLoop` 的请求准备会把 `input.user.system` 追加到 system prompt 末尾，所以在
  `chat.message` 里写入的只读指令会随每一轮模型调用生效。
- OpenCode 1.19.x 只存储 `UserMessage.tools`，不会据此裁剪工具；规划阶段的真正约束是
  `tool.execute.before` 抛错。
- `session.idle` 在会话完成一轮模型工作后触发。
  `client.session.prompt()` 会同步跑完续跑的整轮，因此判定器在 idle handler 内部循环：
  注入后重新取证据再判定，而不是依赖下一次 idle 事件。
- `tool.execute.before` 在工具自身的 `ctx.ask` 之前运行，能看到完整 `args`；抛错会阻止执行
  并把错误返回给模型。
- OpenCode 1.19.x 不触发插件的 `permission.ask` 钩子；JEV `ask` 因此直接落到工具自己的
  原生权限提示（默认 `ask`），用户显式配置为 `allow` 时则会直接通过。
- 子会话（带 `parentID`）不进入治理，避免与父任务的路由/预算互相干扰。
- 结果校验失败、低置信度或预算耗尽时，插件清理状态并自然结束，不强行续跑。

## 3. 状态机与持久化

完整状态 schema：

```ts
interface JevState {
  schemaVersion: 1
  taskId: string
  originalPrompt: string
  phase:
    | "direct"
    | "planning"
    | "executing"
    | "plan_only"
    | "awaiting_plan_decision"
  tier: "small" | "normal" | "strong"
  correctionsUsed: number
  variant?: string
}
```

- `variant` 记录插件为当前任务设置的思考强度名称；`chat.message` 从 `input.variant` 或
  `output.message.variant` 读取用户当前值，并在路由或纠正升级时更新。后续通过
  `client.session.prompt()` 注入的计划执行/纠正请求会沿用这个 `variant`，让续跑保持同样的
  思考强度。
- 只读阶段不保存工具集快照：`tool.execute.before` 每次按当前阶段与完整参数现场判断。
- 状态只存在内存；`restoreState` 仅用于测试与未来持久化适配。
- `correctionsUsed` 是 planning 与 executing 共享的任务级自动纠偏预算，默认和硬上限均为 2；用户手动选择“重新规划”不消耗该预算。

状态流：

```text
chat.message（路由）
  ├─ direct ───────────────────────────────┐
  ├─ plan_only（只读）─────────────────────┤
  └─ planning（只读）                      │
         │ session.idle                    │
         ▼                                 │
       Outcome Judge 校验计划              │
         ├─ retry/replan → 纠正规划 ───────┤（共享自动预算）
         ├─ finish → awaiting_plan_decision
         │            │ 主动询问用户
         │            ├─ 执行 → executing + 执行计划
         │            ├─ 重新规划（可附反馈）→ planning（仍只读）
         │            └─ 结束 → 清空任务，不执行
         └─ 失败/低置信/预算耗尽 → 结束     │
                                           ▼
                                  Outcome Judge 校验交付物
                                    ├─ finish → 结束
                                    ├─ retry/replan → 纠正并续跑
                                    └─ 预算耗尽 → 附说明结束
```

`plan_ask_execute` 的计划校验会额外产生一次 JEV Outcome 请求。只有明确且高置信的 `finish` 才能进入 `awaiting_plan_decision` 并触发用户询问；请求失败、答案不完整、低置信或上下文过大都直接结束。用户回复“执行”后才进入 `executing`；“重新规划”回到 `planning` 且不重新调用路由；“结束”清空任务，不执行任何修改。

`plan_only` 也运行 Outcome Judge，但永远不会转换为 executing。

abort、error、配置不可用等不能安全判定的 settle 路径清空任务状态并自然结束。

## 4. 路由：plan strategy 与 tier

### 4.1 一次请求回答两题

`chat.message` 把原始任务 prompt 截断和脱敏后发给 JEV：

- `plan_strategy`：`direct`、`plan_only`、`plan_ask_execute`；
- `tier`：`small`、`normal`、`strong`，通过 `OPENCODE_JEV_VARIANT_SMALL/NORMAL/STRONG`
  映射为当前模型的思考强度 `variant`，默认 `low`、`high`、`max`。

低于 `OPENCODE_JEV_ROUTE_CONFIDENCE` 时：

- plan strategy 降为 `direct`；
- tier 保持当前思考强度；
- 降级原因写入决策日志。

请求失败也按相同规则安全降级。路由是优化项，不是安全边界。

### 4.2 思考强度切换保护

档位不再对应具体模型，插件也不调用模型切换。路由切换前依次检查：

1. 映射得到的 `variant` 非空且不含空白，否则跳过并告警 `tier-variant`；
2. 从 `client.provider.list()` 的模型目录里找到当前模型（按 `providerID` + `id` 匹配）；
   如果目录中的当前模型声明了 `variants`，目标 `variant` 必须在其中，否则跳过并告警
   `tier-variant:<provider>:<model>:<variant>`；目录没有描述 `variants` 时仍然写入，
   由宿主/provider 决定是否生效。

任一保护失败都保持当前思考强度并最多提示一次，不中断任务。切换本身记录任务 `variant` 并改写
`output.message.variant`，再由 `chat.params` 合并对应的选项片段；不改变会话持久化的默认模型，
也不改变 `output.message.model`。通过 `client.session.prompt()` 注入的计划执行/纠正请求会在
body 中携带 `variant`，同时 `chat.params` 也会按任务状态兜底应用。

### 4.3 只读计划阶段

进入 `planning` 或 `plan_only` 时：

- 只读指令追加到 `output.message.system`；
- 在 `output.message.tools` 中把非只读工具标记为 `false`（1.19.x 仅存储，作为前向兼容）；
- `tool.execute.before` 的 phase gate 强制拦截：只允许内置读取工具和 allowlist 中的只读 shell；
- edit、write 和未知的 custom/MCP 工具直接抛错，错误返回给模型，并附带指引：先以 `Plan:` 标题输出文字计划；
- phase gate 的拦截记为 `permission` 决策 `block (phase_gate)`，进入 `/jev stats` 统计。

**规划阶段自愈**：`planning` 阶段一轮结束时，如果 assistant 文本里没有任何计划证据（`hasPlanEvidence`，如被拦截后直接放弃），插件不调用 Outcome Judge，而是按共享纠正预算注入一条确定性提示（`planNudgeMessage`），要求模型在只读约束下重新输出 `Plan:` 计划；预算耗尽则停下并通过 `noReply` 消息说明未开始执行。这样 `plan_ask_execute` 在真实模型不遵守指令时也能被拉回正轨。这两类自愈动作都会记入决策日志（`outcome` / `planning`，`correction (plan missing)` 或 `settle (corrections budget exhausted)`），因此也会反映在 `/jev stats` 的 corrections / budget-exhausted / by phase 计数里。

### 4.4 计划通过后的主动询问（plan_ask_execute）

计划被 Outcome Judge 接受后，插件不会自动进入执行，而是：

1. 将状态推进到 `awaiting_plan_decision`，并保存 `planExcerpt`；
2. 清空演示记录并发出 `[jev plan]` 询问消息（`noReply: true`）：
   - `1. 执行计划（1 / 执行 / execute）`
   - `2. 重新规划（2 / 重新规划 / replan，可在后面附上修改意见）`
   - `3. 结束，不执行（3 / 结束 / stop）`
3. 在 `session.idle` 中遇到 `awaiting_plan_decision` 直接返回，不重复校验。

用户在 `chat.message` 中的下一条回复由 `parsePlanDecision` 解析（支持编号、英文关键词、中文关键词，以及“好的，执行”“请重新规划”等前缀）：

- **执行**：任务推进到 `executing`，把 `executionInstruction()` 追加到当前用户消息的 `output.message.system`；模型在同一条用户消息的回合里执行已有计划，不额外调用 `client.session.prompt()`。工具集恢复正常，后续 `session.idle` 的 Outcome Judge 按 executing 阶段校验交付物。
- **重新规划**：使用 `withoutPlanExcerpt(toPlanPhase(state, "plan_ask_execute"))` 回到只读 `planning`（清除旧计划摘录），套用只读工具集与 `planInstruction`，再追加 `planRevisionInstruction()`；用户消息里的反馈文本随之可见。修订后的计划再次通过校验后会再次发出同样的询问。手动重新规划不消耗自动纠偏预算。
- **结束**：清空任务状态并追加 `planStopInstruction()`，要求模型不调用任何工具、只简短确认未执行；这条确认回复收尾时，演示模式仍会输出本次选择。
- **无法识别**：忽略询问并直接发送了其他任务时，按普通新任务重新路由（旧 `awaiting_plan_decision` 状态被覆盖）。

询问消息以 `[jev plan]` 开头，会被 `PLUGIN_TEXT` 过滤，不会再次进入路由。

## 5. Outcome Judge 与 continuation

Outcome 请求包含三题：

- `action`：`finish`、`retry`、`replan`；
- `issue`：未完成、测试失败、缺少验证、方法错误、上下文不足等；
- `quality`：质量分数。

证据以原始任务为基准，包括当前阶段、本轮 assistant 的最终回复文本（`assistant_response`，截断并省略敏感内容）、尾部工具证据、该任务已批准操作摘要，以及用户显式启用时的 `git diff --stat`。纯文本交付（如写诗、解释、方案预览）不产生工具证据，必须依靠 `assistant_response` 才能被正确判定；当用户要求先预览/确认再执行后续动作（如确认满意后才落盘）时，交付预览并请求确认即视为 `finish`，不要求也不得提前执行被推迟的动作。

纠正规则：

- `finish`：清空任务状态并自然 settle；
- `retry` / `replan` 且有预算：消费一次预算，用 `client.session.prompt()` 注入 `[jev correction …]` 并续跑；同时按 `OPENCODE_JEV_CORRECTION_ESCALATION`（默认开）把任务思考强度档位提升一档（`small → normal → strong` 对应 `low → high → max`），不超过 `OPENCODE_JEV_CORRECTION_MAX_TIER`（默认 `strong`），并按 §4.2 检查当前模型是否支持目标 `variant`；升级成功时纠正提示会附带说明，纠正请求在 body 中携带升级后的 `variant`（模型保持不变），状态页脚和 `/jev stats` 的 tier 同步更新；
- 预算耗尽：清空状态，并通过 `noReply` prompt 留下可见说明，不续跑；
- planning 的 `finish`：推进到 executing，用执行指令续跑；
- planning 的非明确成功：清空状态并通过 `noReply` prompt 说明未开始执行。

`settle` 使用结构化原因 `finish | low_confidence | unavailable | invalid_answers | context_too_large`，不得用面向用户的字符串作为状态判断。planning 根据原因分别说明低置信、服务不可用、答案无效或上下文过大；这些情况都不自动执行计划。

每个 outcome 日志记录 `correctionPhase: "planning" | "executing"`。`direct` 和 `plan_only` 记为 executing 类交付阶段，以保持日志字段只有这两个批准值。

## 6. 权限裁决

### 6.1 分层策略

每次 `tool.execute.before` 按以下顺序裁决：

1. **阶段门**：planning/plan_only 仅允许内置读工具和 allowlist 中的只读 shell；其他调用直接阻止。
2. **确定性规则**：高危 shell 模式直接阻止；内置读工具直接放行；命中当前任务批准缓存则放行。
3. **JEV 裁决**：干净且已脱敏的工具输入可发送给 JEV。
4. **人工/fail-closed**：`ask`、低置信、敏感输入或远端失败时，`tool.execute.before` 放行并交给工具自己的原生权限提示；敏感输入不进入 JEV，也不会被插件自动允许。

配置缺失或无效时路由退回 direct/当前模型、outcome 跳过，但工具权限仍执行阶段门与确定性规则；需要 JEV 的裁决因拿不到答案而走 `ask` 路径。

整个权限 handler 还有最终异常边界。序列化或其他未预期异常统一转换为脱敏的 fail-closed block，并以 `permission_handler_error` 写入日志；原始异常文本不进入模型上下文或用户提示。

### 6.2 并发

OpenCode 可能并发执行同一 assistant message 内的多个工具调用。插件对每次
`tool.execute.before` 独立裁决，不依赖“终止整批”的语义；每个调用都必须拿到自己的
`allow` / `ask` / `deny`。批准后的工具执行由 OpenCode 并行调度。

### 6.3 人工确认

权限层不再自己渲染四选一菜单，而是把 `ask` 交还 OpenCode 原生权限提示
（once / always / reject），由宿主维护“本会话总是允许”一类的缓存。插件只保留
JEV allow/deny 与确定性规则；敏感输入不会进入 JEV，也不会被插件自动允许。

注意：OpenCode 1.19.x 不触发插件的 `permission.ask` 钩子，因此 `ask` 是“放行到工具
自身的 `ctx.ask`”，而不是插件主动发起提示；如果用户把对应权限配置为自动 `allow`，
该调用不会被再次确认。JEV `deny` 仍由 `tool.execute.before` 抛错硬阻断。

## 7. 重启、恢复与用户接管

任务状态只按 `sessionID` 存在内存 `Map` 中。

V1 API 没有存储钩子，因此：

- server 重启后不会恢复 corrections budget 和 `variant`；
- planning/plan_only 的只读约束不依赖快照：每次 `tool.execute.before` 按当前阶段判断；
- OpenCode 的 fork/分支由宿主管理；插件在新 session 上从空任务状态开始，
  不跨分支复制批准缓存。

`variant` 表示当前任务生效的思考强度；模型由用户和 OpenCode 自己选择，插件永远不会切换模型。

## 8. 数据披露与脱敏

### 8.1 外发规则

| 数据 | 是否发送给 JEV | 处理 |
|---|---|---|
| 任务 prompt | 是 | 截断并擦除配置 secret 字面量 |
| 普通工具名和输入 | 是 | 敏感键脱敏，长度受限 |
| 干净 shell 命令 | 是 | 脱敏后用于权限语义判断 |
| 命中凭据模式的命令 | 否 | 仅本地人工确认或 fail-closed |
| 敏感文件工具证据 | 否 | 整条替换为省略标记 |
| 尾部工具结果 | 是 | 最多 10 条，截断和脱敏 |
| `git diff --stat` | 仅显式启用 | 默认关闭，不发送 diff 内容 |
| API key | 否 | 只进入 Authorization header；正文和日志擦除 |

敏感命令检测从窄规则开始：`Authorization`/`Bearer`、常见 `KEY=value` 凭据上下文、私钥头、已知配置 secret 字面量。不得用无上下文的广义高熵规则，以免把 git SHA、哈希常量或普通 base64 误判为凭据。证据第二层（输出文本检测）使用同一组窄凭据上下文模式：工具输出内嵌 `Bearer`/`Authorization` 头或私钥头时整条省略；纯高熵字符串（git SHA、哈希常量）不算凭据。

证据保护：

1. 路径/参数命中 `.env`、credentials、私钥等模式时整条工具证据省略；
2. key 命中 api key、authorization、password、secret、access token 等模式时值替换为 `[redacted]`；
3. 配置 secret 字面量在序列化文本中再次全文擦除；
4. 序列化后超过 96,000 字符时拒绝该次判断，不静默截断到上限；
5. JEV 错误只保留枚举原因，不记录响应体、URL 或 provider 文本。

## 9. 开关与降级模型

只有明确关闭才完全旁路所有四个决策点：

- `OPENCODE_JEV_ENABLED=false`（启动级）；
- `/jev off`（当前会话级）。

`/jev on` 只能重新打开当前会话开关，不能覆盖环境变量 `OPENCODE_JEV_ENABLED=false`。

远端配置缺失、无效、超时或服务错误采用分层降级：

- route：`direct`，保持当前模型；
- outcome：不自动纠正或执行计划，自然结束；
- permission：保留 phase gate 和确定性规则，需要远端判断时转人工，无 UI 则阻止；
- 日志：仅在配置能够确定安全日志目录时写入，写入失败不影响 agent loop。

这一区分保证“优化功能可降级，权限边界不因配置错误而打开”。

## 10. JEV 客户端

客户端使用原生 `fetch` 和显式 type guard：

- 校验每个问题都有匹配类型的答案；
- choice 必须属于 criteria；score 必须是 `[0, 档位数)` 内的有限数（实测 Decisions API 返回各档概率加权的期望值，可为小数，如 `score 3.9` + `P(3)=0.06, P(4)=0.93`）；
- confidence 必须在 `[0,1]`；概率键必须完全匹配且总和误差不超过 0.02；
- 禁止 HTTP redirect，避免 Authorization header 泄漏；
- 429、500、502、503、524、529 和一次瞬态 transport failure 最多重试一次；
- 两次尝试共享同一个总超时，不把最坏等待翻倍；
- auth/其他 4xx 不重试；
- 请求级 abort signal 与超时 signal 合并，显式取消不重试。

## 11. 日志

日志目录优先级：

1. `OPENCODE_JEV_LOG_DIR`；
2. `$XDG_STATE_HOME/opencode-jev`；
3. macOS：`~/Library/Application Support/opencode-jev`；
4. Windows：`%LOCALAPPDATA%/opencode-jev`；
5. 其他/回退：`~/.local/state/opencode-jev`。

目录权限强制为 `0700`，日志文件强制为 `0600`。每个 session 使用独立文件：

```text
decisions-<sanitized-session-id>.jsonl
```

日志只记录决策种类、task id、问题、结构化答案/置信度、延迟、usage、最终生效动作、可选错误枚举和 outcome 的 `correctionPhase`。不记录原始 prompt、原始工具参数、响应体或密钥。

非决策类告警（路由/档位低置信降级、思考强度名称无效/当前模型 variants 不支持跳过、计划未交付、注入失败等）不打印到控制台，而是以纯文本追加到同目录的告警日志：每会话 `warnings-<sanitized-session-id>.log`，无会话的启动告警（如远程决策未配置）写入 `warnings.log`；同样强制 `0600` 权限，写入失败静默忽略。

`decisionKind` 取值：`route`、`permission`、`outcome`、`tool_review`、`compaction`。扩展种类的 `effective` 约定：

- `tool_review`：`continue` / `retry_tool` / `change_approach` / `stop`，降级时追加 ` (degraded: <reason>)`；
- `compaction`：`preserved`（本地确定性决策，无远程请求）。

## 12. 配置

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `OPENCODE_JEV_ENABLED` | `true` | `false` 明确关闭 |
| `OPENCODE_JEV_URL` | `https://openrouter.ai/api/alpha/decisions` | JEV endpoint |
| `OPENCODE_JEV_API_KEY` | 必填 | 决策 API 凭据 |
| `OPENCODE_JEV_MODEL` | `typesafe/jev-1.13` | 决策模型 |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | 整次请求总超时，1–60000 ms |
| `OPENCODE_JEV_VARIANT_SMALL` | `low` | `small` 档映射的思考强度（当前模型 variant 名称） |
| `OPENCODE_JEV_VARIANT_NORMAL` | `high` | `normal` 档映射的思考强度 |
| `OPENCODE_JEV_VARIANT_STRONG` | `max` | `strong` 档映射的思考强度 |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.8` | route/tier 置信阈值 |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | permission 置信阈值 |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | outcome 置信阈值 |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | 任务共享预算，硬上限 2 |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | 是否发送 `git diff --stat` |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | 纠正时是否自动提升思考强度档位 |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | 自动升级的最高档位（`small`/`normal`/`strong`） |
| `OPENCODE_JEV_LOG_DIR` | 平台状态目录 | 覆盖日志目录 |

命令与界面：

- `OPENCODE_JEV_ENABLED=false`：启动级明确关闭（OpenCode 1.19.x 没有插件 CLI 参数）；
- `/jev`：显示状态、阶段、tier、预算；
- `/jev stats`：汇总本会话 JSONL 日志中的决策统计（路由分布、权限 allow/ask/block、outcome 结果与阶段、JEV 调用次数/延迟/token），并附带当前任务状态；
- `/jev off`、`/jev on`：修改当前会话开关；
- `/jev demo on`、`/jev demo off`（裸 `/jev demo` 切换）：会话级演示模式，默认关闭、只观察不改变治理；任务收尾时以 `noReply` 消息追加 `[jev demo]` 块，列出本次任务触发的决策点、置信度与效果；
- 子会话（带 `parentID`）不治理。

## 13. 测试策略

### 13.1 纯单元测试

覆盖响应 schema、路由降级、思考强度 variant 保护、状态恢复、证据脱敏、敏感命令检测、权限规则、预算、客户端超时/abort/重试、日志统计和日志权限。

### 13.2 V1 插件接线测试

用测试桩模拟 OpenCode V1 的 `client`、`chat.message`、`tool.execute.before`、`tool.execute.after`、`experimental.session.compacting`、`command.execute.before` 和 `session.idle`，验证：

- 配置无效时权限仍 fail-closed；
- 路由与 tier 改写、规划只读阶段、phase gate 拦截与日志；
- permission 的 allow/ask/deny、确定性规则和 JEV 裁决；
- outcome 的 finish / 低置信 / 不可用 / 纠正预算 / 纠正时档位升级及上限与关闭开关；
- 规划阶段自愈（拦截指引、缺少计划证据时按预算提示、预算耗尽停止）；
- 工具复核的失败预筛、敏感跳过、去重、每回合 4 次上限、指引追加与降级不改输出；
- 压缩检查点内容（阶段、请求、计划摘录、批准操作）与 off / 无任务时跳过；
- 演示模式默认静默、`/jev demo` 开关与状态显示、任务 settle 后 `[jev demo]` 块包含触发的决策点与效果；
- `/jev`、`/jev stats`、`/jev off|on`、`/jev demo` 的命令注册与输出；
- 子会话不治理、降级路径和敏感输入不外发。

### 13.3 端到端与冒烟测试

使用 `scripts/mock-jev.mjs` 启动本地确定性 Decisions API，配合真实 `opencode serve` 验证路由、只读阶段、权限拦截、结果校验、规划自愈与 `/jev stats`；真实决策服务用于验证认证、延迟与降级行为。人工 smoke 覆盖四个决策点、降级和敏感命令不外发。

完成标准：类型检查通过；全部测试通过；端到端场景通过；人工 smoke 覆盖四个决策点、降级与敏感命令不外发。

## 14. 非目标与安全边界

- 插件不是操作系统沙箱，也不能降低 OpenCode 进程自身权限；不可信执行仍需容器或其他系统级隔离。
- 不提供跨 session / 跨分支的批准缓存；人工“总是允许”由 OpenCode 原生权限系统维护。
- 并发工具调用逐个裁决，不保证一批调用原子地全部阻止。
- 不对配置损坏时的 route/outcome 可用性作强保证，但权限不得 fail-open。
- 不自动上传完整 diff、文件内容、凭据命令或原始决策响应。

## 15. 扩展决策点

### 15.1 工具结果复核（`tool.execute.after`）

确定性预筛先于远程调用：跳过只读/UI 工具；命中非零退出码（`exitCode`/`exit_code`/`exit`）或失败模式（`exit code N`、`command failed`、行首 error/fatal/panic/exception/traceback、常见错误类型与 `ENOENT`/`EACCES` 等、`command not found`、`N failed`）才进入复核。输出含凭据上下文（私钥头、bearer、authorization 头）时整条丢弃不上送；否则按密钥字面量擦除并截断至 1200 字符。

每个用户回合最多 4 次 JEV 请求，按 `callID` 去重；阈值复用 `outcomeConfidence`。外发 state：`active_task`（task_id、phase、original_prompt）+ `tool_result`（tool、脱敏参数、标题、输出、可选 exit_code、prior_reviews）。结论为 `continue` / `retry_tool` / `change_approach` / `stop`；非 `continue` 的指引以 `\n\n` 追加到 `output.output`，模型在同一轮立即可见。失败或低置信降级为 `continue`，不修改输出。

### 15.2 压缩检查点（`experimental.session.compacting`）

本地确定性决策，无远程请求：存在活动任务且未 `/jev off` 时，向 `output.context` 追加 `[JEV CHECKPOINT - preserve across compaction]` 块，包含 task/phase/tier/纠正进度、脱敏截断的原始请求（600）、`plan_to_preserve`（已接受的计划摘录，1200；规划通过并进入执行时保存）、最近 8 条已批准操作（各 120）以及当前阶段约束（规划阶段强调只读，否则强调完成前不得标记结束）。每次压缩记一条 `compaction` / `preserved` 日志；无任务或 off 时不注入也不记日志。
