<div align="center">

# OpenCode Sentinel

**让 OpenCode 的每一步都有据可依。**

挂在 [OpenCode](https://opencode.ai) 上的 JEV 治理插件：从任务开始到收尾设置五道关卡，分别决定读写权限、回复节奏、思考强度、工具调用是否放行、交付是否过关。每个判断都带置信度——有把握就执行，没把握就降级，拿不准的事交还给你。

`权限门` · `回复偏好` · `思考强度` · `工具权限` · `结果校验`

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode 1.19.x](https://img.shields.io/badge/OpenCode-1.19.x-6f42c1)
![TypeScript 5.x](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![powered by JEV](https://img.shields.io/badge/powered_by-JEV_Decisions_API-7c3aed)

硬规则守死线，JEV 管中间地带，拿不准的事留给人。

**[English](README.md)** | **简体中文**

</div>

---

## 目录

- [核心机制](#核心机制)
- [五道关卡](#五道关卡)
- [权限门与工具权限](#权限门与工具权限)
- [安装](#安装)
- [配置项](#配置项)
- [命令与演示模式](#命令与演示模式)
- [已知边界](#已知边界)
- [开发](#开发)

## 核心机制

| 层级 | 负责方 | 职责 |
|---|---|---|
| 硬规则 | 插件本地规则 | 危险命令硬拒绝、读写权限门、内置读工具放行 |
| 中间地带 | JEV Decisions API | 权限识别、回复偏好、思考强度、权限裁决、结果校验 |
| 不确定 / 高风险 | 你 | 低置信度降级与 `ask` 裁决，交给 OpenCode 原生权限提示 |

```text
用户 prompt
   │
   ▼
路由：access_mode + response_pace + tier（同一个 JEV 请求）
   ├─ default（可读可写）
   ├─ read_only（只拦写入）
   ├─ write_only（只拦读取）
   └─ normal / urgent / unhurried（回复节奏）
        │
        ▼
tool.execute.before：硬拒绝 → 权限门 → 确定性规则 → JEV 裁决
        │
        ▼
session.idle → 结果校验
   ├─ finish → 结束
   └─ retry / replan → 有界纠正并续跑
```

- **首轮生效**：权限门只限制当前任务的首轮回复及其全部工具调用；首次 `session.idle` 后关闭，后续纠正续跑仍受硬拒绝和常规权限链约束。
- **历史隔离**：每次发给模型前会清理历史 `system` 指令并隐藏 `[jev demo]` 展示块，避免旧的只读/偏好指令或演示模板影响后续任务。
- **状态保存在内存**：按 session 保存；OpenCode 重启后任务状态会清空。

## 五道关卡

| # | 关卡 | OpenCode V1 钩子 | 输出 | 作用 |
|---|---|---|---|---|
| 1 | 权限门 | `chat.message` | `default` / `read_only` / `write_only` | 识别读写限制；低置信、答案缺失或请求失败回退 `default` |
| 2 | 回复偏好 | `chat.message` | `normal` / `urgent` / `unhurried` | 控制回答详略与节奏；低置信、缺失或失败回退 `normal` |
| 3 | 模型档位 | `chat.message` → `chat.params` | `small` / `normal` / `strong` | 映射到当前模型的思考强度，默认 `low` / `high` / `max`，不切换模型 |
| 4 | 工具权限 | `tool.execute.before`（宿主触发时还有 `permission.ask`） | 放行 / 询问 / 拒绝 | 危险命令硬拒绝 → 权限门 → 确定性规则 → JEV 裁决 |
| 5 | 结果校验 | `event: session.idle` | `finish` / `retry` / `replan` | 校验最终交付；最多自动纠正 2 次并可升档思考强度 |

- `tier` 和 `access_mode` 共用 `OPENCODE_JEV_ROUTE_CONFIDENCE`；`response_pace` 使用单独的 `OPENCODE_JEV_PACE_CONFIDENCE`。
- 思考强度只作用于当前这一轮请求，始终不切换模型。目标 `variant` 不可用或不支持时保留当前强度并记录一次性告警。
- 回复偏好只改变风格与详略，不改变权限、档位、安全规则或结果校验，也不跳过必要验证；用户显式格式要求优先。

## 权限门与工具权限

### 三种权限门

| 模式 | 放行 | 拦截 |
|---|---|---|
| `default` | 正常读写，交给常规权限链 | 无额外限制（危险命令仍被硬拒绝） |
| `read_only` | 读类/中性工具；任意非写入 shell 命令，包括管道、只读探测和内联脚本读取 | 写类/写入暗示工具；写相关 shell，包括文件重定向、写命令、内联 Python/Node 写入等 |
| `write_only` | 中性工具；写类工具与非读取 shell 继续进入 JEV 权限裁决 | 读类/读取暗示工具；读相关 shell，包括读命令和内联脚本读取等 |

- `read_only` 下被权限门直接放行的只读 shell 不会进入 JEV，因此演示块中不会出现 `工具权限` 行；只有真正进入 JEV 的调用才有放行/询问记录。
- `write_only` 下通过权限门的写操作仍会继续走 JEV 权限裁决；写工具和命令不是无条件放行。
- 权限门按操作方向分析，覆盖常见 POSIX/PowerShell 命令及内联 Python/Node 读写 API，但不是完整解释器。

### 权限裁决

权限链路：危险命令硬拒绝 `hard_deny` → 权限门 `permission_gate` → 确定性规则（内置读放行、任务批准、敏感输入本地处理）→ JEV 裁决。

| 结果 | 含义 | 行为 |
|---|---|---|
| `allow (jev)` | 明确在授权范围内且低风险 | 插件不拦截、不额外要求人工确认；是否仍提示取决于 OpenCode 自身权限配置 |
| `ask (human)` | 授权不明确、风险未知或 JEV 不可用 | 不自动放行，交回 OpenCode 原生权限提示；宿主配置自动放行时仍会执行 |
| `block (jev_deny)` | JEV 判定拒绝 | 直接抛错阻断，工具不执行 |

> OpenCode 1.19.x 不会触发插件的 `permission.ask` 钩子；`ask` 依赖宿主自身的权限提示，例如把配置设为 `"permission": {"bash": "ask"}`。

## 安装

需要 **OpenCode 1.19.x**（V1 插件 API）、**Node.js 22+**，以及使用 **DeepSeek** 模型的 OpenCode。

**1. 拉取仓库并安装依赖：**

先克隆仓库（已经下载或已有本地仓库可跳过 `git clone`），然后**进入包含 `package.json` 的仓库目录**安装依赖。

macOS / Linux：

```bash
git clone https://github.com/qwerty-yes/tyrgznsj.git
cd tyrgznsj
npm install
pwd
```

Windows PowerShell：

```powershell
git clone https://github.com/qwerty-yes/tyrgznsj.git
cd tyrgznsj
npm install
(Get-Location).Path
```

- 可以把仓库克隆到任意目录；关键是 `npm install` 必须在包含 `package.json` 的目录中执行。
- 安装完成后该目录下会出现 `node_modules/`。
- 最后一条 `pwd` / `(Get-Location).Path` 输出的路径，就是下一步要填进配置的插件绝对路径（如果你的仓库目录叫别的名字，以实际目录名为准）。

**2. 注册插件到 `opencode.json(c)`：**

在 OpenCode 使用的 `opencode.json` 或 `opencode.jsonc` 中写入以下配置（项目根目录或全局配置均可）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/absolute/path/to/tyrgznsj"]
}
```

把 `/absolute/path/to/tyrgznsj` 替换成上一步输出的**插件目录绝对路径**，该目录必须包含 `package.json` 和 `index.ts`：

- macOS / Linux 示例：`/Users/you/plugins/tyrgznsj`。
- Windows 示例：`C:/opencode-plugins/tyrgznsj`，或写成 `C:\\opencode-plugins\\tyrgznsj`（JSON 中反斜杠要写两个）。
- 注意路径要指向仓库文件夹本身，不是里面的 `src` 目录，也不是它的上一级目录。
- 也可以把整个仓库复制到工作区的 `.opencode/plugin/sentinel/`，然后填写复制后的绝对路径。

使用 `plugin`（单数）；`plugins` 是 V2 配置键，OpenCode 1.19.x 会忽略。本地绝对路径、`file://` URL 或已发布的 npm 包名均可。

**3. 配置模型与 JEV 接口凭据**：

- **OpenCode 对话模型**：需使用 **DeepSeek** 模型（插件按 DeepSeek 的思考强度 `low` / `high` / `max` 映射档位），启动后在 OpenCode 中用 `/models` 选择 DeepSeek 模型。
- **决策模型**：使用**阿里百炼 System One** 接口。
- 配置方式只有一种：在启动 `opencode` 的同一个终端会话里**临时**设置环境变量（关闭终端即失效，不写入任何配置文件）。

macOS / Linux：

```bash
export DEEPSEEK_API_KEY="your-deepseek-api-key"
export OPENCODE_JEV_API_KEY="your-api-key"
export OPENCODE_JEV_URL="https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
export OPENCODE_JEV_MODEL="decision-model"
```

Windows PowerShell：

```powershell
$env:DEEPSEEK_API_KEY = "your-deepseek-api-key"
$env:OPENCODE_JEV_API_KEY = "your-api-key"
$env:OPENCODE_JEV_URL = "https://<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1/systemone"
$env:OPENCODE_JEV_MODEL = "decision-model"
```

环境变量在插件加载时读取，修改后需重启 OpenCode。

**4. 启动 OpenCode** 并提交任务即可。输入 `/jev` 查看当前状态。

## 配置项

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `OPENCODE_JEV_API_KEY` | — | JEV 接口凭据（必填） |
| `OPENCODE_JEV_URL` | `https://openrouter.ai/api/alpha/decisions` | Decisions 接口地址 |
| `OPENCODE_JEV_MODEL` | `typesafe/jev-1.13` | JEV 模型 |
| `OPENCODE_JEV_VARIANT_SMALL` / `_NORMAL` / `_STRONG` | `low` / `high` / `max` | 各档位映射的思考强度 variant |
| `OPENCODE_JEV_TIMEOUT_MS` | `3000` | 单次请求超时（`1`–`60000`） |
| `OPENCODE_JEV_ROUTE_CONFIDENCE` | `0.5` | 权限门与模型档位的最低置信度 |
| `OPENCODE_JEV_PACE_CONFIDENCE` | `0.8` | 回复偏好最低置信度 |
| `OPENCODE_JEV_PERMISSION_CONFIDENCE` | `0.9` | 权限裁决最低置信度 |
| `OPENCODE_JEV_OUTCOME_CONFIDENCE` | `0.8` | 结果校验最低置信度 |
| `OPENCODE_JEV_MAX_CORRECTIONS` | `2` | 自动纠正预算（硬上限 2） |
| `OPENCODE_JEV_OUTCOME_GIT_DIFF` | `false` | 结果证据附带 `git diff --stat` |
| `OPENCODE_JEV_CORRECTION_ESCALATION` | `true` | `retry`/`replan` 时纠正轮次自动升一档思考强度 |
| `OPENCODE_JEV_CORRECTION_MAX_TIER` | `strong` | 自动升级可达到的最高档位 |
| `OPENCODE_JEV_LOG_DIR` | 平台状态目录 | 每会话 JSONL 决策日志 |
| `OPENCODE_JEV_ENABLED` | `true` | 设为 `false` 关闭远程决策 |

配置不合法时会降级而不是崩溃：路由退回 `default` 权限、`normal` 偏好并保留当前思考强度；权限仍执行权限门与确定性分层；结果校验跳过。

## 命令与演示模式

| 命令 | 作用 |
|---|---|
| `/jev` | 查看当前任务的权限、偏好、档位与状态 |
| `/jev stats` | 汇总本会话的路由、偏好、权限、结果判定、JEV 调用与 token |
| `/jev on` / `/jev off` | 开启或关闭本会话治理 |
| `/jev demo [on\|off]` | 开关演示模式；裸命令为切换 |

演示模式开启后，任务正常收尾会追加一条 `[jev demo]` 消息块，列出本次触发的决策点、置信度与效果，不触发模型回复，也不计入模型回合。每个新任务会清空上一任务的演示记录。

命令通过插件 `config` 钩子注册；如未出现，可手动添加：

```jsonc
{
  "command": {
    "jev": { "template": "OpenCode Sentinel status.", "description": "Show or toggle OpenCode Sentinel" }
  }
}
```

## 已知边界

- 这是工作流控制，不是操作系统级沙箱，插件与 OpenCode 同进程同权限。
- OpenCode 1.19.x 不触发 `permission.ask`；JEV 的 `ask` 依赖宿主原生提示，宿主配置为自动放行时会直接执行。
- 权限门按操作方向判定，能识别常见命令和内联脚本读写，但极少数混淆写法可能漏判或保守拦截。
- 任务状态、纠正计数和演示记录只保存在内存中，重启后丢失。
- `/jev` 需要一次模型回合来展示状态；OpenCode 没有 server 侧状态栏 API。
- 结果校验依赖 `session.idle` 与会话消息格式，宿主 API 变化时需要适配。
- 带 `parentID` 的子代理会话不治理，继承父会话的路由。

## 开发

```bash
npm install
npm run typecheck
npm test
```

测试覆盖纯决策模块以及用模拟 OpenCode client 验证 V1 插件接线。[scripts/mock-jev.mjs](scripts/mock-jev.mjs) 提供确定性的本地 Decisions API，便于手工验证，设计说明见 [docs/design.md](docs/design.md)。

## License

MIT，见 [LICENSE](LICENSE)。
