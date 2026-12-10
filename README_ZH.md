# Ncode

**Ncode** 是由 [Niwa Labs](https://github.com/niwa-labs) 打造的本地优先、持久运行的编程代理与深度扩展 **Agent Client Protocol (ACP)** 运行时——既面向日常交互式终端开发，也专为 [Niwa](https://github.com/niwa-labs/niwa) 等多代理编排器与宿主客户端构建。

[English](README.md) · **简体中文**

[ACP 与编排控制](#niwa-and-ncode) · [快速开始](#快速开始) · [架构设计](docs/architecture.md) · [使用示例](docs/examples.md) · [文档目录](docs/README.md) · [更新日志](packages/tui/CHANGELOG.zh-CN.md)

![Compatibility: Node.js 22.19+, 24.2+, 25, and 26](docs/assets/node.svg) [![First-party default license: MIT](docs/assets/license.svg)](LICENSE-STATUS.md)

## Ncode 是什么

Ncode 起步于 MiniMax Code 的独立分支，并演进为面向长周期本地会话与多代理编排的自包含运行时。它汇聚了三层工程能力：

- **保留 MiniMax Code 最有价值的基础：** 在隔离沙盒中批处理多步操作的编程式工具执行、统筹多条并行工作线的 **Bunny** 协调器模式、`/advisor` 顾问模型复核，以及默认开启的分层安全边界。
- **结合最新一代 Pi 核心：** 现代化的多模型提供方引擎，以及统一的持久化回合执行、事件日志与崩溃可恢复调度。
- **Ncode 自研的运行时与控制平面：** 面向 [Niwa](https://github.com/niwa-labs/niwa) 等编排器深度扩展的 ACP 协议能力、无回合卡顿的后台自动上下文压缩与可选上下文压缩策略（完整原始历史始终保留可查）、按配置档共享且与 `--no-daemon` 引擎一致的本地守护进程、严格的多配置档隔离，以及支持多 Key 轮询的多提供方 BYOK。

<a id="niwa-and-ncode"></a>

## 面向编排器与宿主客户端的 ACP 控制平面

大多数编程代理只把 ACP 当作薄薄一层的提问与流式文本转发；Ncode 将 `ncode acp` 打造为一等编排控制平面，让 [Niwa](https://github.com/niwa-labs/niwa) 等多代理编排系统与自定义宿主客户端能够可靠地调度、观测、干预并恢复真实的多轮工程负载：

- **无需接管活跃会话即可分页查阅完整历史。** 宿主客户端可按需向前分页读取消息记录、成对关联的工具调用与输出，以及带明确标记的上下文压缩摘要——既不抢占会话所有权，也不打断正在执行的回合。
- **断连不丢结果的回合追踪与完整最终回答。** 编排器可绑定自定义回合 ID，在重连后检查当前活跃回合、最新活动与队列深度；即使流连接中途断开，或此前仅流出了推理思考内容，也能可靠取回已落盘的完整最终回答或脱敏失败原因。
- **实时中途干预、完整队列管理与并发旁路提问。** 客户端可在回合进行中即时注入干预指令，端到端管理持久化后续队列（查看、入队、修改、删除，或将排队消息直接提升为实时干预），并基于当前会话上下文发起只读并发旁路提问而不污染主线对话。
- **子代理委派管控与长周期会话目标。** 宿主可查看运行中或已完成的子代理状态、翻阅委派任务对话记录、向子代理补充指令或将其停止，并创建、更新或清理长周期会话目标及接收实时状态通知。
- **严格的会话级内置工具上限与仅会话 MCP 隔离。** 宿主可将任意会话锁定在显式的内置工具白名单之内，或彻底关闭内置工具与工作区/配置档环境级 MCP 服务器，使会话仅能访问客户端为该会话显式传入的 MCP 工具。工具上限随会话持久化存储、在会话分叉时自动继承，且只能收窄、无法扩大。
- **会话级模型、推理强度、审批与双向交互问卷。** 支持按会话独立设置模型、推理强度、上下文压缩模式、规划/默认模式与权限策略且互不干扰；支持人工审批（含*永久拒绝* / *Always deny*）以及带结构化响应的代理双向交互问卷。

ACP 扩展协议与会话隔离模式详见[架构指南](docs/architecture.md)。

## 持久化运行时、上下文与安全

- **按配置档共享的守护进程与一致的 `--no-daemon` 模式。** 默认情况下，每个配置档由独立的本地后台守护进程托管活跃回合与子代理任务——关闭终端或客户端断开后任务仍继续推进，重连即可恢复。当脚本、封装器或 CI 需要单进程隔离树时，`--no-daemon` 会在当前进程内运行完全一致的持久化回合引擎。
- **不卡顿的后台自动压缩与可选压缩策略。** 长对话会在你继续工作的同时于后台提前准备摘要，避免上下文临近上限时出现突兀停顿，同时将完整原始记录保留在磁盘供随时回看；可选的上下文压缩策略让工具密集型长任务始终保持精简窗口。
- **多提供方 BYOK、多 Key 轮询与严格配置档隔离。** 支持自带 API Key 接入 Anthropic、OpenAI、Google Gemini、MiniMax 或自托管兼容服务（支持多 Key 自动轮询与可选 `/advisor` 顾问模型），也支持登录托管账号。通过 `--profile <name>` 可在同一台机器上彻底隔离凭证、会话、守护进程状态、MCP 服务器、插件与 Skills。
- **顺滑的回合中控制与分层安全。** 终端内按 `Enter` 实时干预当前回合、`Alt+Enter` 排入下一条任务、`Esc` 干净中断并保留已完成的工具输出、`/btw` 发起并发旁路提问，或通过 `ncode --bunny` 启动并行工作线协调。独立的权限模式（`Ask`、`Auto`、`Full access`）、文件系统沙箱（`/sandbox`）以及路由至系统回收站的可恢复删除保护（`/delete-guard`）共同保障自主执行安全可控。

## 一个运行时，四种接入方式

| 接入方式 | 适用场景 |
| --- | --- |
| **ACP 服务（`ncode acp`）** | 接入 [Niwa](https://github.com/niwa-labs/niwa) 等多代理编排器与宿主客户端，提供分页历史、严格工具上限、实时干预、队列控制、委派观测与断连恢复。 |
| **交互式终端（`ncode`）** | 日常编码开发，提供实时 diff、规划模式（`Shift+Tab`）、回合中干预（`Enter`）、排队（`Alt+Enter`）、`/btw` 旁路提问、`/advisor` 复核、`/skills` 与 `--bunny` 协调。 |
| **无界面 CLI（`ncode exec`）** | Shell 自动化与 CI 流水线、本地变更审查（`ncode exec review`），以及结构化 JSON 事件流或 Schema 校验输出。 |
| **[TypeScript SDK](packages/code-sdk/README.md)** | 在 Node.js 应用与后端服务中直接以编程方式嵌入多轮无界面会话。 |

## 快速开始

### 1. 安装

```bash
npm install -g @niwa-labs/ncode
ncode --version
```

重复执行同一条命令即可更新。要求 Node.js `22.19+`（`22.x`）、`24.2+`（`24.x`）、`25` 或 `26`。源码构建与平台前置条件请参阅[安装指南](docs/installation.md)。

### 2. 连接模型

可在 `ncode` 内通过 `/provider` 与 `/model` 交互配置，或直接在终端注册任意兼容接口（支持 `anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`）：

```bash
export ANTHROPIC_API_KEY="your-api-key"
ncode provider add \
  --name anthropic \
  --base-url https://api.anthropic.com \
  --api-format anthropic-messages \
  --model claude-sonnet-4-5 \
  --api-key-env ANTHROPIC_API_KEY \
  --use
```

也可以通过 `ncode login`（`--region global` 或 `cn`）登录托管账号。自定义端点与多 Key 轮询配置见[模型接入示例](docs/examples.md#2-choose-your-own-model)。

### 3. 运行

```bash
ncode                                         # 交互式终端
ncode --continue                              # 恢复当前目录最近一次会话
ncode --bunny                                 # Bunny 并行协调器模式
ncode exec "运行测试并修复所有失败用例"          # 面向脚本与 CI 的无界面执行
ncode acp                                     # 通过 stdio 为 Niwa 与编排器提供 ACP 服务
```

在任意命令上附加 `--profile <name>` 可切换至完全隔离的配置档，附加 `--no-daemon` 可在单进程内运行而不启动后台守护进程。在项目目录执行 `ncode init` 可生成仓库协作指引 `AGENTS.md`。守护进程与配置档生命周期详见[安装与守护进程说明](docs/installation.md#local-daemon)。

## 文档

- [文档总览](docs/README.md)
- [运行时与 ACP 架构设计](docs/architecture.md)
- [安装、配置档、守护进程与沙箱指南](docs/installation.md)
- [模型提供方配置与实用示例](docs/examples.md)
- [能力范围与服务边界](docs/tui-capabilities.md)
- [TypeScript SDK](packages/code-sdk/README.md) · [更新日志](packages/tui/CHANGELOG.zh-CN.md)
- [贡献指南](CONTRIBUTING.md) · [源码状态](docs/open-source-status.md) · [安全说明](SECURITY.md)

卸载全局 CLI：`npm uninstall -g @niwa-labs/ncode`（本地配置档与会话历史默认保留，彻底清理见[更新与卸载](docs/installation.md#update-or-remove)）。

## 许可

第一方代码默认采用 [MIT](LICENSE) 许可，文件或子包已有独立声明时保留原许可。详见[第三方声明](THIRD_PARTY_NOTICES.md)与[许可状态](LICENSE-STATUS.md)。
