<div align="center">

# OpenCode Sentinel

**让 OpenCode 的每一步都有据可依。**

Sentinel 是挂在 [OpenCode](https://opencode.ai) 上的 JEV 治理插件：从任务开头到收尾设五道关卡，分别决定任务的读写权限、回复节奏、给多少思考强度、工具调用是否放行、交付是否过关。每个判断都带置信度——有把握就执行，没把握就降级，拿不准的事交还给你。

`权限门` · `回复偏好` · `思考强度` · `工具权限` · `结果校验`

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

硬规则守死线，JEV 管中间地带，拿不准的事留给人。

**[English](README.md)** | **简体中文**

</div>

---

## 概览

| 层级 | 负责方 | 职责 |
|---|---|---|
| 硬规则 | 插件本地确定性规则 | 危险命令硬拒绝、权限门、内置读工具放行 |
| 中间地带 | JEV Decisions API | 读写权限识别、回复偏好、思考强度、权限裁决、结果校验 |
| 不确定 / 高风险 | 你 | 低置信度降级与 `ask` 裁决，交给 OpenCode 原生权限提示 |

## 决策点

| # | 决策 | OpenCode V1 钩子 | 输出 | 作用 |
|---|---|---|---|---|
| 1 | 权限门 | `chat.message` | `default` / `read_only` / `write_only` | 识别任务的读写限制：只读禁写、严格只写禁读，低置信回退 `default` |
| 2 | 回复偏好 | `chat.message` | `normal` / `urgent` / `unhurried` | 识别用户对回复速度与详略的偏好，追加回复节奏指令，低置信回退 `normal` |
| 3 | 模型档位（思考强度） | `chat.message` → `chat.params` | `small` / `normal` / `strong` | 映射到当前模型的思考强度（默认 `low` / `high` / `max`），不切换模型 |
| 4 | 工具权限 | `tool.execute.before`（宿主触发时还有 `permission.ask`） | 放行 / 询问 / 拒绝 | 危险命令硬拒绝 → 权限门 → 确定性规则 → JEV → `ask` 交给 OpenCode 权限提示 |
| 5 | 结果校验 | `event: session.idle` | `finish` / `retry` / `replan` | 校验最终交付；有界纠正并自动升档思考强度 |

`access_mode`、`response_pace` 与 `tier` 共用一个 JEV 请求。`read_only` 只拦截写相关的工具与 shell 命令（重定向、内联脚本写入等），只读/中性工具与任意非写入 shell 命令均放行；`write_only` 只拦截读相关的工具与 shell 命令（内联脚本读取等），写入与中性操作继续进入 JEV 权限裁决；`default` 不额外限制。权限门低置信、答案缺失或请求失败一律回退 `default`，受限模式不会因置信不足被放宽；回复偏好低置信、缺失或失败回退 `normal`。纠正预算硬上限 **2 次**。

```text
用户 prompt
   │
   ▼
路由：access_mode + response_pace + tier
   ├─ default（可读可写）
   ├─ read_only（只读，禁止修改）
   ├─ write_only（严格只写，禁止读取）
   └─ normal / urgent / unhurried（回复节奏）
        │
        ▼
   tool.execute.before：危险命令硬拒绝 → 权限门 → 确定性规则 → JEV 裁决
        │
        ▼
   idle → 结果校验交付物
      ├─ finish → 结束
      └─ retry/replan → 纠正并续跑
```

- 受限权限有两处保障：对应模式指令追加到 `message.system`，`tool.execute.before` 再按完整参数拦截越权工具/命令；权限门拦截不调用 JEV，也不能被 JEV `allow` 推翻。权限门只限制任务的首轮回复（含该轮全部工具调用）；首次回复结束触发 `session.idle` 后权限门关闭，结果校验注入的纠正续跑不再受其限制（仍受硬拒绝与常规权限链约束）。
- 回复偏好只改变回答风格与详略：`urgent` 争取最快可用的简洁回答，`unhurried` 完整细致并充分验证，`normal` 不追加指令；不改变思考强度、权限门、安全规则或结果校验，也不跳过必要验证，用户显式格式要求始终优先。
- 权限链路：危险命令硬拒绝 → 权限门 → 确定性规则 → JEV 裁决 → `ask` 交给 OpenCode 自己的权限提示。
- 任务状态按 session 存在内存中。V1 插件 API 没有存储钩子，server 重启后状态会丢失。

## 安装

需要 OpenCode **1.19.x**（V1 插件 API，使用 `plugin` 配置键）和 Node.js 22+。

**1. 在本目录安装依赖：**

```bash
npm install
```

**2. 在 `opencode.json(c)` 中注册插件**（全局或项目配置均可）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/absolute/path/to/opencode-sentinel"]
}
```

`plugins`（复数）是 V2 配置键，OpenCode 1.19.x 会忽略它，请使用 `plugin`（单数）。本地目录、`file://` URL 或 npm 包名都可以。

**3. 配置 JEV 接口、凭据和档位的思考强度**（下面以阿里百炼 System One 接口为例）：

```bash
export OPENCODE_JEV_API_KEY="your-api-key"
export OPENCODE_JEV_URL="https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
export OPENCODE_JEV_MODEL="decision-model"
# 可选：覆盖三个档位映射的思考强度（默认 small=low / normal=high / strong=max）
# 取值必须是当前模型 variants 里的名称
# export OPENCODE_JEV_VARIANT_SMALL="low"
# export OPENCODE_JEV_VARIANT_NORMAL="high"
# export OPENCODE_JEV_VARIANT_STRONG="max"
```

插件不会切换模型：档位只改变当前模型这一轮请求的思考强度（例如 DeepSeek 模型支持 `low` / `high` / `max`）。`chat.message` 记录本任务使用的 `variant`，`chat.params` 再把该 variant 对应的选项（如 `{ reasoningEffort: "max" }`）合并进实际发给模型的请求参数。如果当前模型目录没有描述 `variants`，`chat.params` 会回退写入 `reasoningEffort`；如果模型目录明确列出了 `variants` 但不包含目标强度，则保持当前思考强度并写入一次告警日志。环境变量在插件加载时读取，改完需要重启 OpenCode。

**4. 启动 OpenCode** 并提交任务。`/jev` 查看当前任务，`/jev stats` 汇总本会话的决策统计（路由分布、回复偏好分布、权限放行/拦截、结果判定、JEV 调用次数/延迟/token），`/jev off` / `/jev on` 开关本会话的治理，`/jev demo on` / `/jev demo off`（或裸 `/jev demo` 切换）开关演示模式：开启后每个任务正常工作结束时会追加一条 `[jev demo]` 消息块，列出本次任务触发了哪些决策点、置信度与产生的效果（如权限门、回复偏好、模型档位、工具权限、结果校验与纠正升级）。命令通过插件的 `config` 钩子注册；如果你的版本没有列出它，可以手动添加：

```jsonc
{
  "command": {
    "jev": { "template": "OpenCode Sentinel status.", "description": "Show or toggle OpenCode Sentinel" }
  }
}
```

## 配置项

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `OPENCODE_JEV_API_KEY` | — | JEV 接口凭据（必填） |
| `OPENCODE_JEV_URL` | `https://openrouter.ai/api/alpha/decisions` | Decisions 接口地址 |
| `OPENCODE_JEV_MODEL` | `typesafe/jev-1.13` | JEV 模型 |
| `OPENCODE_JEV_VARIANT_SMALL` / `_NORMAL` / `_STRONG` | `low` / `high` / `max` | 档位映射的思考强度（当前模型的 variant 名称），不再切换模型 |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | 单次请求超时（`1`–`60000`） |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.5` | 权限门与模型档位答案的最低置信度 |
| `OPENCODE_JEV_PACE_CONFIDENCE` | `0.8` | 回复偏好答案的最低置信度 |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | 权限答案的最低置信度 |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | 结果答案的最低置信度 |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | 自动纠正预算（硬上限 2） |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | 结果证据附带 `git diff --stat` |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | 结果校验要求 `retry`/`replan` 时，纠正轮次自动升一档思考强度 |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | 自动升级可达到的最高档位（`small`/`normal`/`strong`） |
| `OPENCODE_JEV_LOG_DIR` | 平台状态目录 | 每会话 JSONL 决策日志 |
| `OPENCODE_JEV_ENABLED` | `true` | 设为 `false` 关闭远程决策 |

配置不合法时会降级而不是崩溃：路由退回 `default` 权限、`normal` 回复偏好并保留当前思考强度；权限仍执行权限门与确定性分层；结果校验跳过。

## 与 OpenCode V1 的对应关系

- **路由** — `chat.message` 在用户消息落库前调用 JEV，按档位记录当前任务的思考强度 `variant` 并写入 `output.message.variant`；随后 `chat.params` 把该 variant 的选项合并进实际模型请求（如 DeepSeek 的 `reasoning_effort`），模型保持不变，档位只作用于这一轮，不做会话级切换。置信度不足、映射的思考强度名称无效、或当前模型目录明确不支持该 variant 时会保留当前思考强度，并把一次性的告警写入日志目录的 `warnings-<session>.log`（不打印到输入框）。
- **权限门** — `chat.message` 把 JEV 判定的 `access_mode` 设为任务的读写权限：`default`（可读可写）、`read_only`（只允许读类/中性工具与只读 shell 白名单）、`write_only`（严格只允许写类/中性工具与明确写命令白名单，读类与未知/自定义工具一律拦截）。受限模式会把 `[JEV ACCESS MODE ...]` 指令追加到 `output.message.system`（OpenCode 会把 `message.system` 拼进请求的 system prompt）；`tool.execute.before` 用完整参数强制执行同一道门，被拦下的调用收到对应权限限制的指引。`write_only` 下通过权限门的写操作仍会继续走 JEV 权限裁决；权限门拦截记为 `block (permission_gate)`。
- **偏好门** — `chat.message` 把 JEV 判定的 `response_pace` 存入任务状态：`normal` 不追加系统指令；`urgent` 追加 `[JEV RESPONSE PACE - URGENT]`，要求简洁直接、优先给出最快可用的回答；`unhurried` 追加 `[JEV RESPONSE PACE - UNHURRIED]`，要求完整细致、充分验证。偏好门只影响回答风格与详略，不改变档位、权限门、安全规则或结果校验；低置信、答案缺失或请求失败回退 `normal`。
- **统计** — `/jev stats` 聚合本会话的 JSONL 决策日志：权限门分布（`default` / `read_only` / `write_only`）、回复偏好分布（`normal` / `urgent` / `unhurried`）与档位跳过次数、权限 allow/ask/block 次数、结果判定的 finish/纠正/预算耗尽，以及 JEV 调用次数、平均/最大延迟和 token 用量。它直接读取日志文件，因此重启前的决策也计入。
- **权限** — `tool.execute.before` 在工具自己的权限请求之前运行：危险命令硬拒绝 → 权限门 → 确定性规则 → JEV 裁决都在这里完成。JEV `allow` 放行（若用户配置了原生提示，仍会提示）；`deny` 直接抛错阻断；`ask` 不自动放行，交回 OpenCode 自身的权限提示（宿主 `bash` 权限配为 `allow` 时会直接执行，配为 `ask` 才会弹确认）。`permission.ask` 钩子也实现了，用于会触发它的其他 V1 版本，但 OpenCode 1.19.x 不会触发。
- **结果校验** — `event: session.idle` 标记一轮结束。判定器读取 `client.session.messages()`，把最近一轮的工具 part 转成工具证据；`retry`/`replan` 时通过 `client.session.prompt()` 注入有界纠正。每次纠正会把任务思考强度自动提升一档（`small → normal → strong` 对应 `low → high → max`），不超过 `OPENCODE_JEV_CORRECTION_MAX_TIER`，并检查当前模型是否支持目标 variant；纠正请求使用升级后的思考强度，模型保持不变。只读任务的完成标准是交付读取范围内的完整答案，不会因不能写文件而被反复纠正。
- **演示模式** — 会话级的 `/jev demo [on|off]` 开关（默认关闭，只记录不改变治理行为）。开启后，插件在内存中按任务顺序记录已触发的决策点；当任务正常工作收尾（结果校验 settle、预算耗尽等）时，通过 `client.session.prompt(..., noReply: true)` 追加一条 `[jev demo]` 消息块，不触发模型回复，也不计入仪表盘的模型回合。每个新任务开始时清空上一任务的演示记录。
- **子代理** — 带 `parentID` 的子会话不治理，继承父会话的路由。

## 已知边界

- 这是工作流控制，不是操作系统级沙箱：插件与 OpenCode 同进程同权限。
- OpenCode 1.19.x 不触发插件 `permission.ask` 钩子；JEV `ask` 依赖宿主原生提示，而用户显式配置为自动放行时会直接通过。
- 权限门按操作方向判定：`read_only` 只拦截写相关调用，`write_only` 只拦截读相关调用；方向分析覆盖常见 POSIX/PowerShell/内联 Python、Node 读写操作，但并非完整解释器，极少数混淆写法可能漏判或被保守拦截。
- 任务状态只在内存中，server 重启后不会恢复。
- `/jev` 需要一次模型回合来展示状态行；OpenCode 没有 server 侧状态栏 API。
- 演示模式的 `[jev demo]` 块只能在任务收尾后追加，不会修改助手原本的最终回答文本；演示记录同样只在内存中，server 重启后丢失。
- 结果校验依赖 `session.idle` 事件与会话消息格式，宿主 API 变化时可能需要适配。

## 开发

```bash
npm install
npm run typecheck
npm test
```

测试覆盖纯决策模块，以及用模拟 OpenCode client 验证 V1 插件接线。`scripts/mock-jev.mjs` 提供确定性的本地 Decisions API，方便手工验证。

## License

MIT，见 [LICENSE](LICENSE)。
