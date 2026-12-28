<div align="center">

# OpenCode Sentinel

基于 JEV 的 [OpenCode](https://opencode.ai) 决策治理层。

**规划策略 · 模型路由 · 权限控制 · 结果校验 · 任务续接 · 工具复核 · 压缩保留**

OpenCode Sentinel 在 OpenCode agent 循环中放入带置信度的决策：任务该怎么开始、由哪个模型处理、工具调用是否放行、任务是否真的可以结束；此外还负责追问时的任务续接、运行中的工具结果复核，以及让治理事实跨越上下文压缩的检查点。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

*确定性规则守住硬边界，JEV 处理有界决策，人处理低置信度与高风险情况。*

**[English](README.md)** | **简体中文**

</div>

## 决策点

| 决策 | OpenCode V1 钩子 | 输出 |
|---|---|---|
| 规划策略 | `chat.message` | `direct` / `plan_only` / `plan_then_execute` |
| 模型档位 | `chat.message` → `message.model` | `small` / `normal` / `strong` |
| 任务关系 | 已有活动任务时的 `chat.message` | `continue_task` / `new_task` / `cancel_task` |
| 工具权限 | `tool.execute.before`（宿主触发时还有 `permission.ask`） | 放行 / 询问 / 拒绝 |
| 工具结果复核 | `tool.execute.after` | `continue` / `retry_tool` / `change_approach` / `stop` |
| 结果校验 | `event: session.idle` | `finish` / `retry` / `replan` |
| 压缩检查点 | `experimental.session.compacting` | 追加到压缩上下文的治理检查点 |

`plan_strategy` 与 `tier` 共用一个 JEV 请求。`plan_then_execute` 任务会多花一次结果请求来校验计划，再进入执行。规划修订与执行纠正共享硬上限 **2 次**。

```text
用户 prompt
   │
   ▼
路由：plan_strategy + tier
   ├─ direct ────────────────────────────────┐
   ├─ plan_only（只读）──────────────────────┤
   └─ planning（只读）                        │
        │ idle → JEV 校验计划                 │
        ├─ retry/replan → 修订计划            │
        ├─ finish → 恢复工具，进入执行        │
        └─ 低置信度 / 失败 → 结束             │
                                              ▼
                                  idle → 校验交付结果
                                     ├─ finish → 结束
                                     └─ retry/replan → 纠正并续跑
```

- 只读规划阶段有两处保障：只读指令追加到 `message.system`，`tool.execute.before` 再按完整参数拦下写类工具与非只读 shell 命令。
- 权限链路：阶段门 → 确定性规则 → JEV 裁决 → `ask` 交给 OpenCode 自己的权限提示。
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

**3. 配置 JEV 接口、凭据和三个档位的模型**（下面以阿里百炼 System One 接口为例）：

```bash
export OPENCODE_JEV_API_KEY="your-api-key"
export OPENCODE_JEV_URL="https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
export OPENCODE_JEV_MODEL="decision-model"
export OPENCODE_JEV_MODEL_SMALL="deepseek:deepseek-flash"
export OPENCODE_JEV_MODEL_NORMAL="deepseek:deepseek-flash"
export OPENCODE_JEV_MODEL_STRONG="deepseek:deepseek-flash"
```

模型引用格式是 `provider:modelId`（用冒号；modelId 本身可以包含 `/`）；模型必须在 OpenCode 的模型目录里存在，且对应 provider 已鉴权。环境变量在插件加载时读取，改完需要重启 OpenCode。

**4. 启动 OpenCode** 并提交任务。`/jev` 查看当前任务，`/jev stats` 汇总本会话的决策统计（路由分布、权限放行/拦截、结果判定、任务切换、工具复核、压缩检查点、JEV 调用次数/延迟/token），`/jev off` / `/jev on` 开关本会话的治理，`/jev demo on` / `/jev demo off`（或裸 `/jev demo` 切换）开关演示模式：开启后每个任务正常工作结束时会追加一条 `[jev demo]` 消息块，列出本次任务触发了哪些决策点、置信度与产生的效果（如规划策略、模型档位、任务切换、工具权限、工具结果复核、压缩保留、结果校验与纠正升级）。命令通过插件的 `config` 钩子注册；如果你的版本没有列出它，可以手动添加：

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
| `OPENCODE_JEV_MODEL_SMALL` / `_NORMAL` / `_STRONG` | — | 档位模型，`provider:modelId` |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | 单次请求超时（`1`–`60000`） |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.8` | 路由答案的最低置信度 |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | 权限答案的最低置信度 |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | 结果答案的最低置信度 |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | 自动纠正预算（硬上限 2） |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | 结果证据附带 `git diff --stat` |
| `OPENCODE_JEV_PLAN_AUTO_EXECUTE` | `true` | 计划通过后自动继续执行 |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | 结果校验要求 `retry`/`replan` 时，纠正轮次自动升一档模型 |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | 自动升级可达到的最高档位（`small`/`normal`/`strong`） |
| `OPENCODE_JEV_LOG_DIR` | 平台状态目录 | 每会话 JSONL 决策日志 |
| `OPENCODE_JEV_ENABLED` | `true` | 设为 `false` 关闭远程决策 |

配置不合法时会降级而不是崩溃：路由退回 `direct` 并保留当前模型；权限仍走确定性分层；结果校验跳过。

## 与 OpenCode V1 的对应关系

- **路由** — `chat.message` 在用户消息落库前调用 JEV，并改写 `output.message.model`，档位只作用于这一轮，不做会话级切换。遇到手动换模型、模型不在目录中、上下文超出窗口、模型不支持图片、provider 未鉴权、置信度不足等情况会保留当前模型，并把一次性的告警写入日志目录的 `warnings-<session>.log`（不打印到输入框）。
- **规划阶段** — 只读指令追加到 `output.message.system`（OpenCode 会把 `message.system` 拼进请求的 system prompt），同时把非只读工具写进 `output.message.tools` 标记为禁用。`tool.execute.before` 用完整参数执行同一道门；shell 命令必须命中只读白名单。被拦下的调用会带上指引（让模型先以 `Plan:` 标题输出文字计划）；若规划阶段的一轮结束时没有任何计划证据，插件会按纠正预算把模型拉回只读计划指令，而不是直接判失败；预算耗尽则停下并留下 `[jev]` 说明。
- **统计** — `/jev stats` 聚合本会话的 JSONL 决策日志：路由分布与档位跳过次数、权限 allow/ask/block 次数、结果判定的 finish/纠正/预算耗尽（按阶段拆分），存在任务切换、工具复核或压缩检查点时还会给出对应计数与明细，以及 JEV 调用次数、平均/最大延迟和 token 用量。它直接读取日志文件，因此重启前的决策也计入。
- **权限** — `tool.execute.before` 在工具自己的权限请求之前运行：阶段门、确定性硬拒绝、JEV 裁决都在这里完成。JEV `allow` 放行（若用户配置了原生提示，仍会提示）；`deny` 直接抛错阻断；`ask` 交给 OpenCode 原生权限提示。`permission.ask` 钩子也实现了，用于会触发它的其他 V1 版本，但 OpenCode 1.19.x 不会触发。
- **结果校验** — `event: session.idle` 标记一轮结束。判定器读取 `client.session.messages()`，把最近一轮的工具 part 转成工具证据；`retry`/`replan` 时通过 `client.session.prompt()` 注入有界纠正。每次纠正会把任务模型档位自动提升一档（`small → normal → strong`），不超过 `OPENCODE_JEV_CORRECTION_MAX_TIER`，并继续遵守手动接管、模型目录与鉴权保护；纠正请求使用升级后的模型。计划通过后会以执行指令在路由档位上继续。
- **任务切换** — 已有活动任务时收到新的用户消息，`chat.message` 会先让 JEV 判断是 `continue_task`、`new_task` 还是 `cancel_task`。`continue_task` 保留任务 id、阶段、计划摘录、已批准操作和纠正预算，把追问追加进原始请求，按同样的保护恢复路由模型，并在仍处于规划阶段时重新注入只读规划指令；`cancel_task` 清空任务状态并直接结束，不新建任务；低置信度或请求失败降级为 `new_task`（原有行为）并记录降级原因。
- **工具复核** — 写类/shell/自定义工具结束后，`tool.execute.after` 先做确定性预筛（非零退出码，或标题/输出命中失败模式）；只读与 UI 工具不复核，敏感输出直接丢弃不上送。可疑结果每个用户回合最多发起 **4 次** JEV 请求（按 call id 去重），结论为 `continue` / `retry_tool` / `change_approach` / `stop`；非 `continue` 的指引会追加到 `output.output`，让模型在同一轮立即看到；请求失败降级为 `continue` 且不改动输出。
- **压缩保留** — 存在活动任务时，`experimental.session.compacting` 会向压缩上下文追加 `[JEV CHECKPOINT]` 块：任务 id、阶段、档位、纠正预算、原始请求、已接受的计划摘录（规划转到执行时保存）、最近的已批准操作以及当前阶段约束；每次压缩都会记一条 `compaction` 决策日志。
- **演示模式** — 会话级的 `/jev demo [on|off]` 开关（默认关闭，只记录不改变治理行为）。开启后，插件在内存中按任务顺序记录已触发的决策点；当任务正常工作收尾（结果校验 settle、预算耗尽、取消任务后的下一次 idle 等）时，通过 `client.session.prompt(..., noReply: true)` 追加一条 `[jev demo]` 消息块，不触发模型回复，也不计入仪表盘的模型回合。每个新任务开始时清空上一任务的演示记录。
- **子代理** — 带 `parentID` 的子会话不治理，继承父会话的路由。

## 已知边界

- 这是工作流控制，不是操作系统级沙箱：插件与 OpenCode 同进程同权限。
- OpenCode 1.19.x 不触发插件 `permission.ask` 钩子；JEV `ask` 依赖宿主原生提示，而用户显式配置为自动放行时会直接通过。
- `message.tools` 在 OpenCode 1.19.x 中只存储、不执行；规划阶段的实际约束靠 `tool.execute.before`。
- 任务状态只在内存中，server 重启后不会恢复；压缩检查点只帮助宿主摘要保留治理事实，不会重建插件状态。
- 工具结果复核与压缩保留依赖宿主触发 `tool.execute.after` 与压缩钩子，不触发时这两个决策点保持静默；工具复核预算在每个新用户消息时重置。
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
