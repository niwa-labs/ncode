<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ncode-emblem.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/ncode-emblem-light.png" />
    <img src="docs/assets/ncode-emblem-light.png" height="84" alt="Ncode 徽标" />
  </picture>
</p>

<h1 align="center">Ncode</h1>

<p align="center">
  <strong>关掉终端也能继续工作的多模型编程代理。</strong><br>
  由 <a href="https://github.com/niwa-labs">Niwa Labs</a> 打造 · MiniMax Code 的独立分支 · 基于最新一代 Pi 构建
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> &nbsp; / &nbsp;
  <a href="#快速开始">快速开始</a> ·
  <a href="#task-routing-and-context">任务模式</a> ·
  <a href="#runtime-and-safety">运行时</a> ·
  <a href="#niwa-and-ncode">ACP</a> ·
  <a href="#文档">文档</a> ·
  <a href="packages/tui/CHANGELOG.zh-CN.md">v0.5.11</a>
</p>

![Ncode-chan、学者狐和太空兔身旁，金色星盘环绕着 Pi 核心](docs/assets/ncode-hero.jpg)

<p align="center">
  <a href="docs/installation.md"><img src="docs/assets/node.svg" alt="支持 Node.js 22.19+、24.2+、25 或 26" /></a>
  <a href="LICENSE-STATUS.md"><img src="docs/assets/license.svg" alt="第一方代码默认许可 — MIT" /></a>
</p>

```bash
npm install -g @niwa-labs/ncode
```

<a id="task-routing-and-context"></a>

## 按任务选择模式

输入 `/mode` 或按 `Alt+P`，对比各模式的模型、推理强度和上下文窗口。选中一行即可应用整组设置，也可以直接用 `ncode --mode build` 启动。

![Ncode v0.5.0 模式选择器，当前使用 Default，光标停在 Build，金色标出 M4 顾问，绿色标出 PTC](docs/assets/ncode-modes.png)

<p align="center"><sub>MiniMax Token Plan · 金色表示另有顾问模型参与复核 · 绿色表示启用程序化工具调用</sub></p>

| 模式 | 提示词档位 | 适用场景 |
| --- | --- | --- |
| `default` | `full` | 日常开发，由快速模型执行、M4 顾问复核，可使用完整工具集、MCP 服务器和技能。 |
| `build` | `core` | 使用 400K 窗口下的独立 DeepSeek-Flash `xhigh` 高效完成编码与验证，省去顾问、MCP 与技能开销。 |
| `deep` | `deep` | 以最高推理强度的 Flash 搭配深度验证规则与 M4 强制交付前复核，攻克疑难故障或架构决策。 |
| `explore` | `mini` | 直接调用工具，追踪代码路径或审查仓库。 |
| `fast` | `mini` | 以较低推理强度配合 PTC，筛查日志或批量执行小型检查。 |

这五种内置模式需要 MiniMax 订阅。无论使用哪家模型服务，都可以在 `config.yaml` 的 `modes:` 下自定义模式，或单独选择提示词档位。

### 调整提示词、顾问和工具

- **提示词档位** — `--prompt full|deep|core|mini` 分别对应完整工具集、深度验证、专注编码（`full`/`deep`/`core` 均提供 `edit` 与原子化多文件 `apply_patch`）以及精简高效的极简探索。
- **顾问路由** — 通过 `/advisor` 为日常使用的模型搭配一个复核模型。用 `tool`、`verify`（交付前强制复核）或 `proactive` 控制何时征询顾问意见。
- **并发只读与原子补丁** — 相邻的只读工具调用（`read`、`glob`、`grep`、`web_search`、`tool_search`）围绕串行写入与 Shell 屏障以最高 10 并发成波执行；`apply_patch` 会先全量校验多文件补丁（校验失败时零字节写入）再提交改动。
- **稳健的智能 PTC** — 程序化工具调用（Programmatic Tool Calling）通过 `run_code` 在 QuickJS-WASM 沙箱中批量执行操作，中间结果无需写入提示词，并支持带类型的 `ToolCallError` 捕获恢复与失败时的干净兄弟调用取消。高推理强度下优先直接调用工具，也可用 `--ptc` 或 `--no-ptc` 手动开关。

### 跨回合保留上下文

**KV 缓存保护。** 统一的会话请求模板让主回合与压缩检查点完整共享系统提示词、工具列表、推理强度、缓存保留策略与路由请求头；顾问、专用压缩模型等隔离调用则严格隔离会话标识，不泄漏主会话前缀。如果切换会导致提示词缓存失效，`/model` 和 `/mode` 会先请求确认，以 `fork: true` 启动的子代理也会复用热缓存前缀。

**长会话。** 在 `/context` 中单屏查看上下文占用、活跃上下文与压缩阈值，或在 `/autocompact` 中实时调整模式、阈值与保留策略。自动压缩在交互式 TUI 中默认后台预压缩以实现零等待切换，在 ACP / `exec` 中则按切换时机同步压缩以消除空跑，同时在摘要前原样保留开头和最近的用户指令。完整对话始终保存在磁盘上，上下文溢出时可逐步恢复。

<details>
<summary>工具输出与循环防护</summary>

- `--tool-output-mode raw|stub|filter` 控制进入上下文的输出量。可以保留原始输出、替换为按内容寻址的引用，或按语义过滤结果。
- `--context-preset guarded|distilled` 为上下文和工具输出应用预设。运行时会根据调用结构检测重复调用和来回振荡。

</details>

## 快速开始

### 1. 安装

```bash
npm install -g @niwa-labs/ncode
ncode --version
```

支持 Node.js 22.x（22.19 起）、24.x（24.2 起）、25 或 26。运行 `ncode update`（或在 TUI 中输入 `/update`）即可执行带磁盘空间预检与恢复指引的自更新。平台要求和源码构建步骤见[安装指南](docs/installation.md)。

### 2. 连接模型

运行 `ncode`，用 `/provider` 添加 API 密钥，再用 `/model` 选择模型。使用托管账号时，运行 `ncode login` 并指定 `--region global` 或 `--region cn`。

<details>
<summary>从命令行添加模型服务</summary>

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

支持的接口格式包括 `anthropic-messages`、`openai-completions`、`openai-responses` 和 `google-generative-ai`。自定义端点和多密钥轮换配置见[模型接入示例](docs/examples.md#2-choose-your-own-model)。

</details>

### 3. 运行

在仓库目录中启动交互式会话。

```bash
ncode
```

试着问一句：“从命令行到模型服务，一次请求会经过哪些代码？哪些测试覆盖了这条路径？”

| 下一步 | 命令 |
| --- | --- |
| 恢复当前目录最近的会话 | `ncode --continue` |
| 用极简提示词探索仓库 | `ncode --prompt mini` |
| 让 Bunny 协调并行任务 | `ncode --bunny` |
| 在 CI 中执行任务 | `ncode exec "运行测试并修复失败的用例"` |
| 在 `AGENTS.md` 中生成项目指引 | `ncode init` |

<a id="runtime-and-safety"></a>

## 持久化运行时与安全

默认情况下，**每个配置档都有独立的守护进程**，负责当前回合和子代理。测试期间可以关闭终端，稍后重连查看结果。脚本和 CI 可用 `--no-daemon` 在前台运行同一套持久化执行引擎。交互式终端、`ncode exec`、`ncode acp` 和 `ncoded` 共用同一套断流恢复机制。

### 隔离账号和项目

- **自带密钥（BYOK）** — 接入 Anthropic、OpenAI、DeepSeek、Google Gemini、MiniMax 或自托管的兼容端点，支持按模型适配的推理强度控制、多密钥轮换与独立顾问配置。
- **整洁的 `~/.ncode` 配置档隔离** — 全部状态统一存放于 `~/.ncode`（`NCODE_HOME`），`--profile <name>` 将不同配置档的凭证、会话、守护进程状态、MCP 服务器、插件与技能隔离在互不重叠的兄弟目录中，不改动 `~/.minimax`。详见[配置档与守护进程管理](docs/installation.md#local-daemon)。

### 在任务执行中调整方向

按 `Enter` 立即补充指令，按 `Alt+Enter` 将后续任务加入队列，按 `Esc` 中断并保留已完成的工具结果。主回合运行时，还可以用 `/btw` 并行提出只读问题。

用 `ncode --bunny` 启动 **Bunny** 协调并行任务。选择权限模式（`Ask`、`Auto` 或 `Full access`），用 `/sandbox` 限制文件系统访问范围，用 `/delete-guard` 将可恢复删除的文件移至回收站。

## 一个运行时，四种接入方式

| 接入方式 | 入口 | 用途 |
| --- | --- | --- |
| 交互式终端 | `ncode` | 实时查看差异，用 `Shift+Tab` 切换规划模式，用 `/skills` 浏览技能。 |
| 无界面 CLI | `ncode exec` | 用 `ncode exec review` 自动审查改动，接收 JSON 事件流，或按 Schema 校验输出。 |
| ACP 服务 | `ncode acp` | 让 [Niwa](https://github.com/niwa-labs/niwa) 或其他宿主通过标准输入输出控制会话。 |
| [TypeScript SDK](packages/code-sdk/README.md) | Node.js | 在应用或服务中嵌入多轮无界面会话。 |

<a id="niwa-and-ncode"></a>

## 面向 Niwa 等编排器的 ACP 控制平面

Ncode 扩展了 **Agent Client Protocol（ACP）**，让编排器在断线重连后仍能管理会话。和 `ncode exec` 一样，启动 `ncode acp` 时可以指定 `--mode` 或 `--prompt`。

1. **追踪回合** — 指定自己的回合 ID。无需接管活跃会话，即可向前分页查看消息、配对的工具调用与结果，以及带标记的压缩摘要。
2. **调整任务** — 立即发送指令，或查看、新增、编辑、删除持久化队列中的任务，也可将排队任务转为即时指令。并行的只读问答不会写入主对话。
3. **断线重连** — 查看当前回合、最近活动和队列长度。即使断线前只收到了推理内容，也能取回已保存的最终回答或脱敏后的失败原因。

<details>
<summary>任务委派、工具限制与人工审批</summary>

- **子代理和目标** — 查看运行中或已结束的子代理及其对话记录，补充指令或停止任务。创建、更新或清除会话目标，并接收实时状态通知。
- **工具限制** — 指定内置工具白名单，或同时禁用内置工具和工作区、配置档中的 MCP 服务器，仅开放客户端传入的 MCP 服务器。限制在重启后仍然生效，分叉会话会继承限制，权限只能收紧。
- **会话级控制** — 分别设置模型、推理强度、压缩策略、规划或默认模式以及权限策略。处理人工审批（包括“始终拒绝”），并通过交互式问卷收发结构化回答。

</details>

## 架构

| 层次 | 职责 |
| --- | --- |
| **Ncode** | 在执行模型和顾问之间分配任务，管理上下文，通过 ACP 提供编排控制。 |
| **最新一代 Pi 核心** | 接入多家模型服务，持久化回合和事件日志，在崩溃后恢复任务调度。 |
| **MiniMax Code 基础层** | 提供沙箱内的 `run_code`、Bunny 并行协调、`/advisor` 复核和分层安全控制。 |

[深入了解运行时与 ACP 架构](docs/architecture.md)

## 认识团队伙伴

<table>
  <tr>
    <td width="32%" align="center"><img src="docs/assets/ncode-mascot.jpg" width="240" alt="Ncode-chan 手托三色 Pi 晶体，学者狐坐在肩头，太空兔飞在上方" /></td>
    <td>
      <p><strong>Ncode-chan</strong> 手托三色 Pi 核心。她代表主力代理，负责编辑文件、运行测试，跟进任务直到完成。</p>
      <p><strong>学者狐（Scholar Fox Advisor）</strong> 坐在她的肩头，手拿平板 — 用 <code>/advisor</code> 请它帮忙复核方案。</p>
      <p><strong>太空兔（Space Bunny）</strong> 伴飞在她身旁，既呼应并行协调器 Bunny，也致敬 Ncode 与 MiniMax Code 的渊源。</p>
      <p>
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ncode-emblem.png" />
          <source media="(prefers-color-scheme: light)" srcset="docs/assets/ncode-emblem-light.png" />
          <img src="docs/assets/ncode-emblem-light.png" height="48" alt="Ncode 徽标" />
        </picture><br />
        <sub>Ncode 徽标 — 太空兔面罩 · 白色齿轮 · 金色 π</sub>
      </p>
    </td>
  </tr>
</table>

## 文档

- **上手** — [文档总览](docs/README.md) · [安装与沙箱](docs/installation.md) · [使用示例](docs/examples.md)
- **集成** — [架构设计](docs/architecture.md) · [能力与服务边界](docs/tui-capabilities.md) · [TypeScript SDK](packages/code-sdk/README.md)
- **参与项目** — [贡献指南](CONTRIBUTING.md) · [源码状态](docs/open-source-status.md) · [安全说明](SECURITY.md) · [更新日志](packages/tui/CHANGELOG.zh-CN.md)

[更新或卸载 Ncode](docs/installation.md#update-or-remove) — 执行 `npm uninstall -g @niwa-labs/ncode` 后，配置档和会话历史仍保留在磁盘上。

## 许可

第一方代码默认采用 [MIT](LICENSE) 许可。文件和子包已有的许可仍然有效。详见[第三方声明](THIRD_PARTY_NOTICES.md)和[许可状态](LICENSE-STATUS.md)。
