<div align="center">

# OpenCode Sentinel

**让 OpenCode 的每一步都有据可依。**

Sentinel 是挂在 [OpenCode](https://opencode.ai) 上的 JEV 治理插件：从任务开头到收尾设六道关卡，分别决定怎么开工、派哪档模型、工具调用是否放行、失败后怎么走、交付是否过关，以及压缩上下文时留下哪些治理线索。每个判断都带置信度——有把握就执行，没把握就降级，拿不准的事交还给你。

`规划策略` · `模型路由` · `工具权限` · `工具结果复核` · `结果校验` · `压缩保留`

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

硬规则守死线，JEV 管中间地带，拿不准的事留给人。

**[English](README.md)** | **简体中文**

</div>

## 决策点

| 决策 | OpenCode V1 钩子 | 输出 |
|---|---|---|
| 规划策略 | `chat.message` | `direct` / `plan_only` / `plan_ask_execute` |
| 模型档位（思考强度） | `chat.message` → `chat.params` | `small` / `normal` / `strong`，映射到当前模型的思考强度（默认 `low` / `high` / `max`） |
| 工具权限 | `tool.execute.before`（宿主触发时还有 `permission.ask`） | 放行 / 询问 / 拒绝 |
| 工具结果复核 | `tool.execute.after` | `continue` / `retry_tool` / `change_approach` / `stop` |
| 结果校验 | `event: session.idle` | `finish` / `retry` / `replan` |
| 压缩检查点 | `experimental.session.compacting` | 追加到压缩上下文的治理检查点 |

`plan_strategy` 与 `tier` 共用一个 JEV 请求。`plan_ask_execute` 任务会多花一次结果请求来校验计划；计划通过后不会自动执行，而是主动发一条 `[jev plan]` 询问消息，让你选择 **执行计划 / 重新规划 / 结束不执行**（直接回复 `1`/`执行`、`2`/`重新规划`、`3`/`结束` 等）。自动规划自愈与执行纠正共享硬上限 **2 次**；用户手动选择“重新规划”不消耗自动纠正预算。

```text
用户 prompt
   │
   ▼
路由：plan_strategy + tier
   ├─ direct ────────────────────────────────┐
   ├─ plan_only（只读）──────────────────────┤
   └─ planning（只读）                        │
        │ idle → JEV 校验计划 → 询问用户       │
        ├─ 执行 → 恢复工具，进入执行          │
        ├─ 重新规划 → 修订计划（仍只读）      │
        ├─ 结束 → 不执行，结束                │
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

**4. 启动 OpenCode** 并提交任务。`/jev` 查看当前任务，`/jev stats` 汇总本会话的决策统计（路由分布、权限放行/拦截、结果判定、工具复核、压缩检查点、JEV 调用次数/延迟/token），`/jev off` / `/jev on` 开关本会话的治理，`/jev demo on` / `/jev demo off`（或裸 `/jev demo` 切换）开关演示模式：开启后每个任务正常工作结束时会追加一条 `[jev demo]` 消息块，列出本次任务触发了哪些决策点、置信度与产生的效果（如规划策略、模型档位、工具权限、工具结果复核、压缩保留、结果校验与纠正升级）。命令通过插件的 `config` 钩子注册；如果你的版本没有列出它，可以手动添加：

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
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.8` | 路由答案的最低置信度 |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | 权限答案的最低置信度 |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | 结果答案的最低置信度 |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | 自动纠正预算（硬上限 2） |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | 结果证据附带 `git diff --stat` |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | 结果校验要求 `retry`/`replan` 时，纠正轮次自动升一档思考强度 |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | 自动升级可达到的最高档位（`small`/`normal`/`strong`） |
| `OPENCODE_JEV_LOG_DIR` | 平台状态目录 | 每会话 JSONL 决策日志 |
| `OPENCODE_JEV_ENABLED` | `true` | 设为 `false` 关闭远程决策 |

配置不合法时会降级而不是崩溃：路由退回 `direct` 并保留当前思考强度；权限仍走确定性分层；结果校验跳过。

## 与 OpenCode V1 的对应关系

- **路由** — `chat.message` 在用户消息落库前调用 JEV，按档位记录当前任务的思考强度 `variant` 并写入 `output.message.variant`；随后 `chat.params` 把该 variant 的选项合并进实际模型请求（如 DeepSeek 的 `reasoning_effort`），模型保持不变，档位只作用于这一轮，不做会话级切换。置信度不足、映射的思考强度名称无效、或当前模型目录明确不支持该 variant 时会保留当前思考强度，并把一次性的告警写入日志目录的 `warnings-<session>.log`（不打印到输入框）。
- **规划阶段** — 只读指令追加到 `output.message.system`（OpenCode 会把 `message.system` 拼进请求的 system prompt），同时把非只读工具写进 `output.message.tools` 标记为禁用。`tool.execute.before` 用完整参数执行同一道门；shell 命令必须命中只读白名单。被拦下的调用会带上指引（让模型先以 `Plan:` 标题输出文字计划）；若规划阶段的一轮结束时没有任何计划证据，插件会按纠正预算把模型拉回只读计划指令，而不是直接判失败；预算耗尽则停下并留下 `[jev]` 说明。`plan_ask_execute` 计划通过后，插件进入 `awaiting_plan_decision` 并主动发送 `[jev plan]` 询问消息；你的下一条消息会被解析为：执行计划（进入 `executing`）、重新规划（清除旧计划摘录并回到只读 `planning`，可附修改意见）或结束不执行（清空任务并让模型只做简短确认）。无法识别的回复按新任务正常路由。
- **统计** — `/jev stats` 聚合本会话的 JSONL 决策日志：路由分布与档位跳过次数、权限 allow/ask/block 次数、结果判定的 finish/纠正/预算耗尽（按阶段拆分），存在工具复核或压缩检查点时还会给出对应计数与明细，以及 JEV 调用次数、平均/最大延迟和 token 用量。它直接读取日志文件，因此重启前的决策也计入。
- **权限** — `tool.execute.before` 在工具自己的权限请求之前运行：阶段门、确定性硬拒绝、JEV 裁决都在这里完成。JEV `allow` 放行（若用户配置了原生提示，仍会提示）；`deny` 直接抛错阻断；`ask` 不自动放行，交回 OpenCode 自身的权限提示（宿主 `bash` 权限配为 `allow` 时会直接执行，配为 `ask` 才会弹确认）。`permission.ask` 钩子也实现了，用于会触发它的其他 V1 版本，但 OpenCode 1.19.x 不会触发。
- **结果校验** — `event: session.idle` 标记一轮结束。判定器读取 `client.session.messages()`，把最近一轮的工具 part 转成工具证据；`retry`/`replan` 时通过 `client.session.prompt()` 注入有界纠正。每次纠正会把任务思考强度自动提升一档（`small → normal → strong` 对应 `low → high → max`），不超过 `OPENCODE_JEV_CORRECTION_MAX_TIER`，并检查当前模型是否支持目标 variant；纠正请求使用升级后的思考强度，模型保持不变。计划通过后会先询问你是否执行，确认执行后才带着路由档位的思考强度进入执行。
- **工具复核** — 写类/shell/自定义工具结束后，`tool.execute.after` 先做确定性预筛（非零退出码，或标题/输出命中失败模式）；只读与 UI 工具不复核，敏感输出直接丢弃不上送。可疑结果每个用户回合最多发起 **4 次** JEV 请求（按 call id 去重），结论为 `continue` / `retry_tool` / `change_approach` / `stop`；非 `continue` 的指引会追加到 `output.output`，让模型在同一轮立即看到；请求失败降级为 `continue` 且不改动输出。
- **压缩保留** — 存在活动任务时，`experimental.session.compacting` 会向压缩上下文追加 `[JEV CHECKPOINT]` 块：任务 id、阶段、档位、纠正预算、原始请求、已接受的计划摘录（规划转到执行时保存）、最近的已批准操作以及当前阶段约束；每次压缩都会记一条 `compaction` 决策日志。
- **演示模式** — 会话级的 `/jev demo [on|off]` 开关（默认关闭，只记录不改变治理行为）。开启后，插件在内存中按任务顺序记录已触发的决策点；当任务正常工作收尾（结果校验 settle、预算耗尽等）时，通过 `client.session.prompt(..., noReply: true)` 追加一条 `[jev demo]` 消息块，不触发模型回复，也不计入仪表盘的模型回合。每个新任务开始时清空上一任务的演示记录。
- **子代理** — 带 `parentID` 的子会话不治理，继承父会话的路由。

## 已知边界

- 这是工作流控制，不是操作系统级沙箱：插件与 OpenCode 同进程同权限。
- OpenCode 1.19.x 不触发插件 `permission.ask` 钩子；JEV `ask` 依赖宿主原生提示，而用户显式配置为自动放行时会直接通过。
- `message.tools` 在 OpenCode 1.19.x 中只存储、不执行；规划阶段的实际约束靠 `tool.execute.before`。
- 任务状态只在内存中，server 重启后不会恢复；压缩检查点只帮助宿主摘要保留治理事实，不会重建插件状态。
- `plan_ask_execute` 的询问是会话内的 `[jev plan]` 消息，回复通过 `chat.message` 的编号/关键词解析（如 `1`/`执行`、`2`/`重新规划`、`3`/`结束`）；如果忽略询问直接发其他任务，会按新任务重新路由。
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
