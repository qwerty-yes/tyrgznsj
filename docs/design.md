# OpenCode Sentinel 设计方案 v5

状态：已迁移到 OpenCode 并实现  
基准：OpenCode 1.19.x（V1 插件 API）  
日期：2026-12-29

> 本文档描述 `opencode-sentinel` 在 OpenCode 1.19.x V1 插件 API 上的设计与实现。
> §2 给出决策点与 OpenCode 生命周期的映射；其后章节覆盖决策语义、证据脱敏、失败矩阵与测试策略。

## 1. 目标与边界

`opencode-sentinel` 是一个 OpenCode 插件，在 V1 插件钩子上实现五个决策点：

1. `access_mode`：当前任务首轮回复允许读、允许写还是只读/只写（首轮回复级权限门）；
2. `response_pace`：用户希望多快得到回复（响应偏好门：`normal` / `urgent` / `unhurried`）；
3. `tier`：当前任务应使用哪个思考强度档位（映射到当前模型的 `variant`，不切换模型）；
4. `permission.action`：当前工具调用应放行、询问还是阻止；
5. `outcome`：当前交付物应结束、纠正还是重新规划。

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
│   ├── outcome.ts          # 结果校验与纠正预算
│   ├── permission.ts       # 权限门与工具权限裁决
│   ├── questions.ts        # JEV 问题定义
│   ├── route.ts            # 权限门（access_mode）、响应偏好与模型路由
│   ├── state.ts            # 任务状态
│   └── stats.ts            # 决策日志统计与 `/jev stats` 文本
├── test/                   # 单元测试与插件接线测试
└── docs/design.md          # 本设计
```

## 2. 决策点与 OpenCode 生命周期

| 决策 | OpenCode V1 钩子 | 行为 |
|---|---|---|
| `access_mode` + `response_pace` + `tier` | `"chat.message"` + `"chat.params"` | 一次 JEV 请求同时回答三题；设置任务读写权限与回复节奏，并按档位记录 `variant`；`chat.params` 将 variant 选项合并进模型请求（模型不变） |
| 路由系统指令 | `"chat.message"` + `"tool.execute.before"` | 向 `output.message.system` 注入权限门与回复节奏指令；权限门由 `tool.execute.before` 强制执行同一道门 |
| `permission.action` | `"tool.execute.before"`（辅以 `"permission.ask"`） | 危险命令硬拒绝、权限门、确定性规则、JEV 裁决；`ask` 交给宿主原生提示 |
| `outcome` | `event` → `"session.idle"` | 校验最终交付物；用 `client.session.prompt()` 注入纠正并续跑 |
| 状态 | 内存 `Map<sessionID, SessionRuntime>` | V1 无存储钩子，server 重启后从头开始 |

核心生命周期事实：

- `chat.message` 在用户消息落库前触发，可以直接改写 `output.message` 的 `variant` 和 `system`；
  `runLoop` 之后从数据库读到的 `lastUser` 就是改写后的结果。档位通过任务的 `variant`
  传递思考强度，不改变 `model`，只作用于这一轮，不需要会话级切换。
- OpenCode 1.19.x 不会自动把 `chat.message` 写入的 `variant` 转成请求参数，因此插件另外实现
  `chat.params`：按当前任务的 `variant` 找到 `input.model.variants[variant]` 选项片段
  （如 DeepSeek 的 `{ reasoningEffort: "low" | "high" | "max" }`）并合并进 `output.options`。
  模型目录没有 `variants` 时回退设置 `output.options.reasoningEffort = variant`；模型目录
  有 `variants` 但不含目标 variant 时不修改选项。`chat.params` 每次模型请求都会触发，所以
  同一任务内的多步工具循环也保持相同思考强度。
- `runLoop` 的请求准备会把 `input.user.system` 追加到 system prompt 末尾，所以在
  `chat.message` 里写入的只读/只写指令与回复节奏指令会随每一轮模型调用生效；真正的权限强制约束是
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
  accessMode: "default" | "read_only" | "write_only"
  responsePace: "normal" | "urgent" | "unhurried"
  tier: "small" | "normal" | "strong"
  correctionsUsed: number
  variant?: string
}
```

- `variant` 记录插件为当前任务设置的思考强度名称；`chat.message` 从 `input.variant` 或
  `output.message.variant` 读取用户当前值，并在路由或纠正升级时更新。后续通过
  `client.session.prompt()` 注入的纠正请求会沿用这个 `variant`，让续跑保持同样的思考强度。
- 权限门不保存工具集快照：`tool.execute.before` 每次按当前 `accessMode` 与完整参数现场判断。权限门只在任务首轮回复期间生效（`chat.message` 置 `gateActive = true`，首次 `session.idle` 置 `false`），结果校验注入的纠正续跑不再受权限门限制，但仍受 `hard_deny` 与常规工具权限链约束。
- OpenCode 会把历史 user 消息的 `system` 字段一并放进后续请求，因此 `experimental.chat.messages.transform` 在发送模型前清除旧 user 消息上的 `system`，只保留最后一条 user 消息的当前指令，避免旧的 `[JEV ACCESS MODE ...]` / `[JEV RESPONSE PACE ...]` 污染后续任务；同一钩子也会从模型上下文过滤仅用于界面展示的 `[jev demo]` 消息。
- 状态只存在内存；`restoreState` 仅用于测试与未来持久化适配。
- `correctionsUsed` 是任务级自动纠偏预算，默认和硬上限均为 2。

状态流：

```text
chat.message（路由）
  ├─ access_mode = default（可读可写）
  ├─ access_mode = read_only（只读）
  ├─ access_mode = write_only（严格只写）
  ├─ response_pace = normal / urgent / unhurried（回复节奏）
         │
         ▼
   tool.execute.before：危险命令硬拒绝 → 权限门 → 确定性规则 → JEV 裁决
         │
         ▼
   session.idle → Outcome Judge 校验交付物
      ├─ finish → 结束
      ├─ retry/replan → 纠正并续跑
      └─ 预算耗尽 → 附说明结束
```

任务没有 phase 状态；每个任务从路由开始，到 `session.idle` 校验结束或预算耗尽结束。abort、error、配置不可用等不能安全判定的 settle 路径清空任务状态并自然结束。

## 4. 路由：access mode、response pace 与 tier

### 4.1 一次请求回答三题

`chat.message` 把原始任务 prompt 截断和脱敏后发给 JEV：

- `access_mode`：`default`、`read_only`、`write_only`；
- `response_pace`：`normal`、`urgent`、`unhurried`；
- `tier`：`small`、`normal`、`strong`，通过 `OPENCODE_JEV_VARIANT_SMALL/NORMAL/STRONG`
  映射为当前模型的思考强度 `variant`，默认 `low`、`high`、`max`。

低于阈值时：

- access mode（`OPENCODE_JEV_ROUTE_CONFIDENCE`，默认 `0.5`）回退为 `default`；
- response pace（`OPENCODE_JEV_PACE_CONFIDENCE`，默认 `0.8`）回退为 `normal`；
- tier（`OPENCODE_JEV_ROUTE_CONFIDENCE`）保持当前思考强度；
- 降级原因写入决策日志与告警日志。

请求失败或答案缺失也按相同规则安全降级（`default` + `normal` + 保持当前思考强度）。权限门回退方向始终是更宽容的 `default`，因为权限门只是首轮回复级权限识别；真正的安全硬线由 `hard_deny` 与既有工具权限链承担。

### 4.2 思考强度切换保护

档位不再对应具体模型，插件也不调用模型切换。路由切换前依次检查：

1. 映射得到的 `variant` 非空且不含空白，否则跳过并告警 `tier-variant`；
2. 从 `client.provider.list()` 的模型目录里找到当前模型（按 `providerID` + `id` 匹配）；
   如果目录中的当前模型声明了 `variants`，目标 `variant` 必须在其中，否则跳过并告警
   `tier-variant:<provider>:<model>:<variant>`；目录没有描述 `variants` 时仍然写入，
   由宿主/provider 决定是否生效。

任一保护失败都保持当前思考强度并最多提示一次，不中断任务。切换本身记录任务 `variant` 并改写
`output.message.variant`，再由 `chat.params` 合并对应的选项片段；不改变会话持久化的默认模型，
也不改变 `output.message.model`。通过 `client.session.prompt()` 注入的纠正请求会在
body 中携带 `variant`，同时 `chat.params` 也会按任务状态兜底应用。

### 4.3 首轮回复级权限门（access_mode）

权限门只限制当前任务的**首轮回复**（从 `chat.message` 路由到首次 `session.idle`）：该轮内的全部工具调用持续受限；回复结束触发 `session.idle` 后权限门立即关闭，随后结果校验注入的 `retry` / `replan` 纠正续跑不再受权限门限制，但危险命令硬拒绝与常规工具权限链仍然生效。用户发送下一条新消息会创建新任务并重新判定权限门。

任务分为三档：

- `default`：用户没有提出读写限制，或要求修改/创建/运行；不额外限制；
- `read_only`：用户只想读取、分析、解释、评审、查看，或明确不要修改/写文件；
- `write_only`：用户明确只能写/创建、禁止读取现有内容。

工具分类：

- 读类工具：`read`、`grep`、`glob`、`find`、`ls`、`list`、`pwd`、`webfetch`、`websearch`、`codesearch`；
- 写类工具：`write`、`edit`、`patch`、`multiedit`、`apply_patch`、`notebookedit`；
- 中性工具：`question`、`questionnaire`、`todo`/`todowrite`/`todoread`；
- shell：`bash`、`powershell`、`shell`。权限门按操作方向判定，`src/command-effects.ts` 递归分析命令链、管道、重定向、命令替换与内联 Python/Node 读写 API：
  - `read_only` 只拦截写相关调用：写类/写入暗示工具、写命令、文件重定向、内联脚本写入；其余只读 shell（含管道、PowerShell 读 cmdlet、投影、探测脚本）放行；
  - `write_only` 只拦截读相关调用：读类/读取暗示工具、读命令、内联脚本读取；写与中性操作通过门后继续进入 JEV 权限裁决；
- 自定义/MCP 工具按名称方向提示判断；无法确定方向的非相反方向工具 `pass` 进入常规权限链，不再因白名单缺失被直接拦截。

判定顺序（`adjudicate` 与 `tool.execute.before` 一致）：

1. 确定性硬规则 `hard_deny` 永远最先执行（`rm -rf`、`sudo`、`chmod|chown 777` 等），记 `block (hard_deny)`；
2. 权限门：
   - `read_only` 放行读类/中性工具与所有非写入 shell；写类/写入暗示工具、写相关 shell `block (permission_gate)`；未知非写工具 `pass`；
   - `write_only` 放行中性工具、写类工具与非读 shell（继续进入后续权限裁决）；读类/读取暗示工具、读相关 shell `block (permission_gate)`；未知非读工具 `pass`；
   - `default` 全部放行到下一层；
3. 原有工具权限层：内置读工具自动放行、任务批准缓存、敏感输入本地处理、JEV `allow/ask/deny`（`ask` 交宿主原生提示）。

权限门拦截不调用 JEV；通过权限门的写操作仍走 JEV 权限裁决，且 JEV `allow` 不能推翻权限门拦截。权限门拦截传入的报错包含对应模式指引：

- `read_only`：当前任务只读，禁止修改，直接给出读取范围内的分析/方案；
- `write_only`：当前任务只写，禁止读取，直接创建/写入。

拦截日志为 `permission` 决策 `block (permission_gate)`，演示块显示 `工具权限 → <tool>：block (permission_gate)，只读/只写权限门拦截`。

### 4.4 权限门系统指令

`chat.message` 按 `accessMode` 向 `output.message.system` 追加指令，`default` 不追加：

- `read_only`：`[JEV ACCESS MODE - READ-ONLY]`，告知禁止创建/修改/删除及变更命令，只交付读取范围内的文字结果；
- `write_only`：`[JEV ACCESS MODE - WRITE-ONLY]`，告知只写、禁止读取现有文件或命令，直接创建/写入。

用户消息里的显式要求优先于指令。低置信或 JEV 不可用时回退 `default`，演示块相应显示降级说明。

### 4.5 响应偏好门（response_pace）与系统指令

`response_pace` 只描述用户对回复速度与详略的偏好，从用户提问中提取，不看任务难度或风险：

- `normal`：默认节奏，不追加系统指令；
- `urgent`：用户明确着急或要求立刻回复；`chat.message` 追加 `[JEV RESPONSE PACE - URGENT]`，要求简洁直接、优先最快可用的回答、减少背景说明；
- `unhurried`：用户明确说不着急或要求完整细致；追加 `[JEV RESPONSE PACE - UNHURRIED]`，要求完整细致、充分检查与验证。

回复节奏只影响回答风格与详略，不改变 `tier`、权限门、硬拒绝、安全规则或结果校验，也不跳过必要的验证；用户显式格式要求始终优先。低置信、答案缺失或请求失败回退 `normal`。任务状态保存 `responsePace`，`/jev` 状态行和 `/jev stats` 的 `routes`/`response pace` 统计会体现该结果。

## 5. Outcome Judge 与 continuation

Outcome 请求包含三题：

- `action`：`finish`、`retry`、`replan`；
- `issue`：未完成、测试失败、缺少验证、方法错误、上下文不足等；
- `quality`：质量分数。

证据以原始任务为基准，包括当前 `access_mode`（`access_mode` 字段）、本轮 assistant 的最终回复文本（`assistant_response`，截断并省略敏感内容）、尾部工具证据、该任务已批准操作摘要，以及用户显式启用时的 `git diff --stat`。纯文本交付（如写诗、解释、方案预览）不产生工具证据，必须依靠 `assistant_response` 才能被正确判定；当用户要求先预览/确认再执行后续动作（如确认满意后才落盘）时，交付预览并请求确认即视为 `finish`，不要求也不得提前执行被推迟的动作。

纠正规则：

- `finish`：清空任务状态并自然 settle；
- `retry` / `replan` 且有预算：消费一次预算，用 `client.session.prompt()` 注入 `[jev correction …]` 并续跑；同时按 `OPENCODE_JEV_CORRECTION_ESCALATION`（默认开）把任务思考强度档位提升一档（`small → normal → strong` 对应 `low → high → max`），不超过 `OPENCODE_JEV_CORRECTION_MAX_TIER`（默认 `strong`），并按 §4.2 检查当前模型是否支持目标 `variant`；升级成功时纠正提示会附带说明，纠正请求在 body 中携带升级后的 `variant`（模型保持不变），状态页脚和 `/jev stats` 的 tier 同步更新；
- 预算耗尽：清空状态，并通过 `noReply` prompt 留下可见说明，不续跑。

`settle` 使用结构化原因 `finish | low_confidence | unavailable | invalid_answers | context_too_large`，不得用面向用户的字符串作为状态判断。`read_only` 任务的完成标准仍是交付读取范围内的答案/方案，不应因不能写文件而反复纠正。

## 6. 权限裁决

### 6.1 分层策略

每次 `tool.execute.before` 按以下顺序裁决：

1. **确定性硬拒绝**：高危 shell 模式直接阻止（`hard_deny`），永远先于权限门。
2. **权限门**：仅在首轮回复 `gateActive` 为真时按 `accessMode` 拦截越权工具/命令（`permission_gate`）；允许的读/中性调用直接放行，允许的写调用继续下一层；`session.idle` 后门关闭，纠正续跑直接进入后续权限链。
3. **确定性规则**：内置读工具直接放行；命中当前任务批准缓存则放行。
4. **JEV 裁决**：干净且已脱敏的工具输入可发送给 JEV。
5. **人工/fail-closed**：`ask`、低置信、敏感输入或远端失败时，`tool.execute.before` 放行并交给工具自己的原生权限提示；敏感输入不进入 JEV，也不会被插件自动允许。

配置缺失或无效时路由退回 `default`/当前模型、outcome 跳过，但工具权限仍执行权限门与确定性规则；需要 JEV 的裁决因拿不到答案而走 `ask` 路径。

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

- server 重启后不会恢复 corrections budget、`responsePace` 和 `variant`；
- 权限门约束不依赖快照：首轮回复内每次 `tool.execute.before` 按当前 `accessMode` 判断，首次 `session.idle` 后关闭，不再约束纠正续跑；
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

只有明确关闭才完全旁路所有五个决策点：

- `OPENCODE_JEV_ENABLED=false`（启动级）；
- `/jev off`（当前会话级）。

`/jev on` 只能重新打开当前会话开关，不能覆盖环境变量 `OPENCODE_JEV_ENABLED=false`。

远端配置缺失、无效、超时或服务错误采用分层降级：

- route：`default` 权限、`normal` 回复节奏，保持当前思考强度；
- outcome：不自动纠正，自然结束；
- permission：保留危险命令硬拒绝、权限门（按已记录的 accessMode）和确定性规则，需要远端判断时转人工，无 UI 则阻止；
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

日志只记录决策种类、task id、问题、结构化答案/置信度、延迟、usage、最终生效动作和可选错误枚举。不记录原始 prompt、原始工具参数、响应体或密钥。

非决策类告警（路由/回复偏好/档位低置信降级、思考强度名称无效/当前模型 variants 不支持跳过、注入失败等）不打印到控制台，而是以纯文本追加到同目录的告警日志：每会话 `warnings-<sanitized-session-id>.log`，无会话的启动告警（如远程决策未配置）写入 `warnings.log`；同样强制 `0600` 权限，写入失败静默忽略。

`decisionKind` 取值：`route`、`permission`、`outcome`。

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
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.5` | access_mode/tier 置信阈值 |
| `OPENCODE_JEV_PACE_CONFIDENCE` | `0.8` | response_pace 置信阈值 |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | permission 置信阈值 |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | outcome 置信阈值 |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | 任务共享预算，硬上限 2 |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | 是否发送 `git diff --stat` |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | 纠正时是否自动提升思考强度档位 |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | 自动升级的最高档位（`small`/`normal`/`strong`） |
| `OPENCODE_JEV_LOG_DIR` | 平台状态目录 | 覆盖日志目录 |

命令与界面：

- `OPENCODE_JEV_ENABLED=false`：启动级明确关闭（OpenCode 1.19.x 没有插件 CLI 参数）；
- `/jev`：显示状态、access mode、response pace、tier、预算；
- `/jev stats`：汇总本会话 JSONL 日志中的决策统计（`default`/`read_only`/`write_only` 分布、`normal`/`urgent`/`unhurried` 偏好分布、权限 allow/ask/block、outcome 结果、JEV 调用次数/延迟/token），并附带当前任务状态；
- `/jev off`、`/jev on`：修改当前会话开关；
- `/jev demo on`、`/jev demo off`（裸 `/jev demo` 切换）：会话级演示模式，默认关闭、只观察不改变治理；任务收尾时以 `noReply` 消息追加 `[jev demo]` 块，列出本次任务触发的决策点、置信度与效果；
- 子会话（带 `parentID`）不治理。

## 13. 测试策略

### 13.1 纯单元测试

覆盖响应 schema、路由与回复偏好降级、思考强度 variant 保护、状态恢复、证据脱敏、敏感命令检测、权限规则、预算、客户端超时/abort/重试、日志统计和日志权限。

### 13.2 V1 插件接线测试

用测试桩模拟 OpenCode V1 的 `client`、`chat.message`、`tool.execute.before`、`command.execute.before` 和 `session.idle`，验证：

- 配置无效时权限仍 fail-closed；
- 路由与 tier 改写、access mode 权限门（`default` / `read_only` / `write_only`）、回复偏好（`normal` / `urgent` / `unhurried`）与系统指令、权限门拦截与日志；
- permission 的 allow/ask/deny、硬拒绝、权限门、确定性规则和 JEV 裁决；
- outcome 的 finish / 低置信 / 不可用 / 纠正预算 / 纠正时档位升级及上限与关闭开关；
- 演示模式默认静默、`/jev demo` 开关与状态显示、任务 settle 后 `[jev demo]` 块包含触发的决策点与效果；
- `/jev`、`/jev stats`、`/jev off|on`、`/jev demo` 的命令注册与输出；
- 子会话不治理、降级路径和敏感输入不外发。

### 13.3 端到端与冒烟测试

使用 `scripts/mock-jev.mjs` 启动本地确定性 Decisions API，配合真实 `opencode serve` 验证路由、权限门、回复偏好、权限拦截、结果校验与 `/jev stats`；真实决策服务用于验证认证、延迟与降级行为。人工 smoke 覆盖五个决策点、降级和敏感命令不外发。

完成标准：类型检查通过；全部测试通过；端到端场景通过；人工 smoke 覆盖五个决策点、降级与敏感命令不外发。

## 14. 非目标与安全边界

- 插件不是操作系统沙箱，也不能降低 OpenCode 进程自身权限；不可信执行仍需容器或其他系统级隔离。
- 不提供跨 session / 跨分支的批准缓存；人工“总是允许”由 OpenCode 原生权限系统维护。
- 并发工具调用逐个裁决，不保证一批调用原子地全部阻止。
- 不对配置损坏时的 route/outcome 可用性作强保证，但权限不得 fail-open。
- 不自动上传完整 diff、文件内容、凭据命令或原始决策响应。
