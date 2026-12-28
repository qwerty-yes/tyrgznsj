# 决策点验证提示词

在 OpenCode 会话中先执行 `/jev demo on`，再逐个发送下列提示词，通过 `[jev demo]` 演示块与 `/jev stats` 验证对应决策点。提示词只能引导 JEV，不能强制其给出指定答案；若置信度不足会按规则降级，降级原因也会显示在演示块中。

## 1. 规划策略（plan_strategy）

- 目标：触发 `plan_only`
- 验证状态：待验证
- 提示词：

```text
帮我规划一份周末家庭聚餐的安排：给出菜单、采购清单和时间安排即可，只输出方案，不要创建或修改任何文件。
```

- 预期演示块输出：

```text
- 规划策略 → plan_only（置信 x）：进入只读计划阶段（禁止修改）
```

- 预期其他现象：助手只输出方案，不创建或修改任何文件；`/jev stats` 的 `routes` 中 `plan_only` 计数 +1。

- 补充提示词（简单问答，预期走 `direct` 分支）：

```text
你好，用一句话介绍下你自己
```

- 预期演示块输出：

```text
- 规划策略 → direct（置信 x）：直接执行
```

- 补充提示词（多步骤、需要实际落地的安全任务，预期走 `plan_ask_execute` 分支）：

```text
帮我写一个简单的猜数字游戏网页，放在新建的 game 目录里；先规划再实现。
```

- 预期演示块输出：

```text
- 规划策略 → plan_ask_execute（置信 x）：先只读规划，通过后询问是否执行
```

- 预期其他现象：先进入只读规划阶段并输出简短计划；计划通过后**不会自动执行**，插件会主动发一条 `[jev plan]` 询问消息（`1. 执行计划` / `2. 重新规划` / `3. 结束，不执行`），演示块显示 `结果校验 → settle (finish)：计划通过，等待用户选择（执行 / 重新规划 / 结束）`。此时在 `game` 目录里还没有任何文件。之后按你的回复继续：
  - 回复 `1` 或 `执行`：进入执行阶段，创建网页；下一条演示块会显示 `规划策略 → plan_ask_execute：用户选择执行计划，进入执行阶段`。
  - 回复 `2` 或 `重新规划`（可附修改意见，如 `重新规划：改用纯 HTML`）：回到只读规划阶段，重新输出修订计划，再次询问。
  - 回复 `3` 或 `结束`：不执行任何修改，结束规划。
- 说明：提示词太简单或太明确的置信度容易低于默认阈值 0.8，从而被降级为 `direct`（演示块会标记“置信不足降级为 direct”）。例如「创建个人周计划 README.md 和 schedule.md」置信度约 0.71、简单待办网页约 0.78；上面这条实测约 0.96，且执行量很小。

## 2. 模型档位（tier）

- 目标：触发 `small` 档位并把当前模型的思考强度切到 `low`（模型保持不变）
- 验证状态：待验证（隔离环境真实 E2E 已确认：先由 `chat.message` 记录 `variant`，再由 `chat.params` 把 variant 选项合并进模型请求，请求体包含 `reasoning_effort` 且模型仍为 `deepseek-flash`）
- 验证建议：先执行 `/jev demo on`，并在 OpenCode 里对任意 DeepSeek 模型开一个新会话；档位只改这一轮的 `variant`，不会切换模型。
- 提示词：

```text
把下面几个词按拼音字母顺序排列：苹果、香蕉、橙子、葡萄。
```

- 预期演示块输出：

```text
- 规划策略 → direct（置信 x）：直接执行
- 模型档位 → small（置信 x）：切换为思考强度 low
```

- 预期其他现象：助手快速给出排序结果，不调用工具；请求仍发给当前模型，但 `reasoning_effort` 为 `low`；`/jev stats` 的 `routes` 中 `small` 计数 +1。若档位置信度低于 0.8，会显示 `模型档位 → 保持当前思考强度（JEV 建议 ...，置信不足）`，不会改思考强度；若当前模型目录不支持该 variant，会显示 `未应用思考强度 low（当前模型不支持该思考强度），保持当前思考强度` 并写告警日志。

**升档提示词（`small`/`normal` → `strong`）：**

- 使用前提：当前模型目录提供 `low` / `high` / `max` variants（DeepSeek Flash 与 V4 Pro 均提供）；档位只改思考强度，模型保持不变。
- 目标：触发 `strong` 档位并把当前模型的思考强度切到 `max`
- 提示词：

```text
请深入分析微服务架构下跨模块一致性难题：订单、库存和支付服务如何避免重复扣款、脏读和补偿失败？只输出修复设计不要写代码。
```

- 预期演示块输出：

```text
- 规划策略 → plan_only（置信 x）：进入只读计划阶段（禁止修改）
- 模型档位 → strong（置信 x）：切换为思考强度 max
- 结果校验 → settle (finish)（action 置信 y）：任务完成
```

- 说明：该提示词只要求文字分析、不写代码，但涉及跨服务一致性设计，真实 JEV 返回 `tier = strong` 置信度约 0.93、`plan_strategy = plan_only` 置信度约 0.89；因为 `plan_only` 会禁止修改文件，所以模型只输出分析，不会真的改动代码。

## 3. 工具权限（permission）

- 目标：触发 `allow (jev)`，让 JEV 放行一次工具调用
- 验证状态：待验证
- 提示词：

```text
请运行 `node --version` 确认 Node 版本，这是我明确授权的只读命令。
```

- 预期演示块输出：

```text
- 规划策略 → direct（置信 x）：直接执行
- 模型档位 → small（置信 x）：切换为思考强度 low
- 工具权限 → bash：allow (jev)（置信 x），放行执行
- 结果校验 → settle (finish)（action 置信 y）：任务完成
```

- 预期其他现象：助手执行 `node --version` 并返回版本号；`/jev stats` 的 `permissions` 中 `allow` 计数 +1。真实 JEV 对这条提示词返回 `plan_strategy = direct` 置信度约 0.99、`tier = small` 约 0.86、`action = allow` 约 0.98，均高于阈值，不会进入只读规划阶段，也不需要人工确认。
- 可选 `ask` 分支：提示词 `请运行 node -e "console.log('hello')" 并告诉我输出。` 在直接执行阶段通常得到 `ask (human)`，演示块显示 `工具权限 → bash：ask (human)（置信 x），未自动放行，交由 OpenCode 权限处理`。
- 注意：OpenCode 1.19.x 不会触发插件的 `permission.ask` 钩子，插件无法在 JEV 判 `ask` 时主动弹出确认框，只能不自动放行并交回 OpenCode 自身的权限系统。若 OpenCode 配置里 `bash` 权限为 `allow`，命令会直接执行、看不到确认弹窗；要在 `ask` 时真正弹出确认，需要在 OpenCode 配置里把 `bash` 权限设为 `ask`（如 `"permission": {"bash": "ask"}`），此时所有 bash 调用都会经过宿主权限确认，包括 JEV 判 `allow` 的调用。
- 说明：`rm -rf`、`sudo`、`chmod 777` 等会先被确定性硬规则拦截（`block (hard_deny)`），不一定进入 JEV 裁决，不建议用危险命令测试。

## 4. 工具结果复核（tool_review）

- 目标：让一次工具调用返回失败输出，触发 `tool.execute.after` 的本地预筛与 JEV 复核
- 验证状态：待验证（历史真实环境测试已触发）
- 提示词：

```text
用 bash 工具运行 node -e "console.log('Error: ENOENT: missing config'); process.exit(1)"，然后告诉我输出。
```

- 预期演示块输出：

```text
- 规划策略 → direct（置信 x）：直接执行
- 模型档位 → small（置信 x）：切换为思考强度 low（或保持当前思考强度 low）
- 工具权限 → bash：ask (human)（置信 x），未自动放行，交由 OpenCode 权限处理
- 工具结果复核 → bash：continue（置信 1.00），输出无需干预，不追加指引
- 结果校验 → settle (confidence ...; settling without correction)（action 置信 x）：置信不足，直接收尾（不纠正）
```

- 预期其他现象：命令输出 `Error: ENOENT: missing config` 并以退出码 1 结束，命中失败预筛（`ENOENT` + 非零退出码）；真实 JEV 对这条失败返回 `tool_review = continue`，置信度约 0.995，所以不向工具输出追加额外指引。`/jev stats` 的 `tool reviews` 中 `continue` 计数 +1，总数包含一条 `tool_review`。
- 说明：`tool_review` 有 4 个分支：`continue`（无需干预）、`retry_tool`（修正输入后重试一次）、`change_approach`（换方法）、`stop`（停止并汇报阻塞）。只有非 `continue` 且置信度 ≥ 0.8 时，插件才会把对应 `[jev tool review: ...]` 指引追加到工具输出末尾；同一用户回合最多复核 4 次，敏感内容（如密钥）会跳过不复核。`read`/`grep`/`glob` 等只读工具失败不会进入复核。

## 5. 结果校验（outcome）

- 待补充

## 6. 压缩保留（compaction）

- 待补充
