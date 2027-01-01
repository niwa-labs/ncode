# Ncode 更新日志

## 0.6.1 · 2027-01-01

- **修复**：在 Ncode 启动后台进程时关闭终端后，之后的启动会因 `spawn.lock` 报错退出。现在下次启动时会自动清除残留的锁。
- **上下文大小显示统一**：上下文窗口为 1048576 token 的自定义模型现在显示为 `1M`，与 `400K`、`512K` 的写法一致。

## 0.6.0 · 2027-01-01

- **MiniMax Code 0.9.4**：Ncode 现基于上游 0.9.4。新增插件市场（`/plugins`、`ncode plugin marketplace`）、外部助手、存储智能清理、会话移动到其他项目、模型故障切换、`review-link` 状态栏项、粘贴长度限制、更快的 Bunny，以及俄语、德语、西班牙语和巴西葡萄牙语运行时文案。
- **使用自定义模型时，数据不再发送给 MiniMax**：登录 MiniMax 后，使用其他模型的回合不再调用 MiniMax 的网页搜索、媒体工具、网站发布、连接器、mcode-tools 和云端权限检查。可通过 `/tools` 开启，用 `--minimax-services` 仅为本次启动开启，或在 `config.yaml` 中设置 `minimaxServices.enabled`。
- **`/tools` 菜单**：按组开关内置工具：网页搜索、媒体、云端工具、网页读取和子代理。选择会保存，并从下一条消息起生效。
- **自定义模型支持图片**：Ncode 会从服务器获知自定义模型能否读取图片，并直接发送图片。无法识别图片的模型在开启 MiniMax 服务后可使用 `images_understand` 工具。
- **工具更可靠**：PTC 程序在运行前先检查，语法错误会指出所在行。含 `$ref` 的工具 schema、Gemini 工具调用和 Windows 进程清理更可靠，`/advisor` 支持参数补全。
- **修复**：页脚更新后全屏正文为空；后台任务重复通知；进程终止的后台命令丢失结果；`.mcp.json` 变更后 MCP 审批一直失败；Codex 登录端口未释放。
- **变更**：上下文窗口小于 32,000 token 的模型会被拒绝并显示错误；SQLite 备份保留 3 天；模型未声明上限时最多发送 24 张图片。
- 基于 MCode 0.9.4（`17405ed74d`，内置 `mcode-tools` 0.0.8），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.17 · 2026-12-31

- **修复长回答结束后误报 “The turn window closed” 的问题**：当一次回答（含推理内容）超过约 2,000 个流式片段时，即使回答已完成并保存，也可能显示 “The turn window closed before the turn ended”。现在，界面会在此类回答收尾时保持读取位置。
- **重新连接后可靠获知回合结果**：界面重新连接到已结束的回合时，现在会收到真实结果（包括失败），不再误报回合状态未确认，也不会无限等待。
- **M Plan 不再显示无关的 5 小时额度**：当 5 小时窗口不会限制你时，状态栏、`/status` 和 `/usage` 会将其隐藏：包括 Scale 档位，以及 Go、Explore、Build 档位下的 M4、DeepSeek V4.1 Flash、图像和视频模型。不限量的 5 小时窗口也会隐藏。旧版 Token Plan 账户仍保留该窗口。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.9.1 功能与修复，内置 `mcode-tools` 0.0.8），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.16 · 2026-12-31

- **自定义提供商支持推理强度**：可通过 `ncode provider add --effort-levels low,medium,high --default-effort high` 声明自定义模型支持的推理强度档位，也可在 `/provider` 中为已有连接编辑 **Effort levels** 和 **Default effort**。声明后，`--effort`、`/model` 和 ACP 客户端均可选择这些档位，`provider list --json` 也会显示它们。使用 `--use` 时，保存前会逐一测试所有已声明的档位。
- **更清晰的错误提示与清除行为**：自定义模型未声明档位时，`--effort` 的错误信息会说明如何添加。保存空的档位列表现在会清除已存储的档位，而不再保留旧值。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.9.1 功能与修复，内置 `mcode-tools` 0.0.8），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.15 · 2026-12-25

- **修复冻结插件 MCP 工具导致回合装配崩溃的问题**：将原地 `Object.defineProperty` 写入 MCP 服务器来源标记（`attachRuntimeToolMcpServer`）替换为纯浅拷贝辅助函数（`withRuntimeToolMcpServer`），并在目录过滤前统一完成标记，避免在 `mcode-browser` 等插件暴露不可扩展的冻结 MCP 工具时抛出 `Cannot define property Symbol(mcpServerProvenance), object is not extensible`，同时保持共享插件快照不可变、`def`/`impl` 归属引用一致以及选择器统计计数准确。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.9.1 功能与修复，内置 `mcode-tools` 0.0.8），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.14 · 2026-12-22

- **基于摘要锁定的项目 `.mcp.json` 信任门禁与 MCP 传输加固**：在启动项目级 `.mcp.json` 服务器前强制执行配置摘要审批，提供 TUI 启动信任弹窗、`/mcp` 管理操作以及 `ncode mcp list|approve|revoke` CLI 命令（项目 OAuth 登录受审批门禁保护，撤销审批时自动失效已存令牌）；为 MCP HTTP/stdio 传输增加私有网络 SSRF 防护、项目与用户配置的重定向请求头剥离及 OAuth 发现流程对齐。
- **托管端点迁移至 `code.minimax.*`、`mcode-tools` 0.0.8、LLM 请求 gzip 压缩与数组型 `delta.content`**：将托管 MiniMax 端点迁移至 `code.minimax.cn` / `code.minimax.io`（兼容识别旧默认配置），将内置 `mcode-tools` 升级至 `0.0.8`（来自 `@minimax-ai/code@0.9.1`），为 LLM 与 `count_tokens` 请求启用透明 gzip 压缩（自动剥离过时的 `Content-Length` 请求头），在 `openai-completions` 中支持结构化数组形式 `delta.content` 片段，对齐 MiniMax `User-Agent`，选择性记录会话应用版本并持久化缓存破坏诊断日志。
- **MCode 0.9.1 运行时、TUI、ACP 与技能安全对齐**：新增 `task_output` 批量等待（`task_ids` 支持 1–32 个任务并支持宿主新输入提前唤醒）、PTC 不可用工具直接调用拦截、后台任务完成引导去重、归档会话级联取消活跃后台任务以及切换后引导连续性；移植 TUI 通知接力（含过期清理、浮层处理与轮询），新增 `ncode acp --config <path>`，并阻止工作区或非内置技能覆盖受保护或保留的内置技能。
- **统一百分比跑道自动压缩尾部与收紧默认阈值**：将保留的原文尾部完全统一为 `(blocking - background)` 百分比跑道（移除旧版 `+20K` 叠加），将默认后台预热提前量收紧至 `40K`（400K 以下上限 `12%`——例如 `400K` 为 `75%→85%`、`1M` 为 `81%→85%`、`200K` 为 `58%→70%`），精简 `/autocompact` 面板移除冗余尾部行，在零尾部后台截断时将小型尾回合对齐至回合起点，并避免零跑道跨度的极小窗口回退到 20K 尾部。
- **TUI 与 ACP 交互细节优化**：直接输入 `/goal` 按 `Enter` 即可打开目标菜单，在提示词建议中过滤多语言纯文本弃权回复，并在仅有一条模型/来源记录时省略 TUI 退出汇总与 ACP `/usage`、`/context` 用量表中的冗余 `Total` 行。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.9.1 功能与修复，内置 `mcode-tools` 0.0.8），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.13 · 2026-12-21

- **扩展 `/goal` 资源上限、两阶段沙箱命令验证、交互式 TUI 面板与 ACP 协议**：新增单目标 `turnBudget`、`timeBudgetSeconds` 与 `tokenBudget` 上限；新增沙箱化 Shell 验证命令（`verifyCommand`），可与 LLM `evaluator`/`subagent` 验证器共存，超长日志自动落盘至 CAS 并附带回读引用；新增内置预设（`quick`、`work`、`night`、`day`、`marathon`、`unlimited`）与行内前缀解析的交互式 `/goal` 配置面板；在 `--no-daemon` ACP 附着时安全暂停陈旧活跃目标并通过 goal epoch 守卫重启队列取消；新增扩展 ACP 目标协议规范（`docs/goal-acp-api.md`）与 `minimax-code/goalCapabilities` 能力声明。
- **后台任务完成输出截断对齐与压缩/溢出恢复加固**：将后台任务结果投递预览接入共享头尾截断器（约 `1/3` 头部 + `2/3` 尾部、`\r` 进度条折叠，以及指向 `task_output` `offset` 或已保存输出文件的单一截断提示）；新增 300 秒摘要超时、事件日志恢复脚注与 70/50/35% 溢出收缩阶梯；在恢复前校验目标会话持久化历史记录，将常规回合 `Esc` 取消传播至进行中的摘要请求，并加固分片种子导入校验与中止后晚到摘要抑制。
- **提示词、KV 缓存、循环守卫与只读旁路会话机制对齐**：确保 `full`、`core`、`deep` 与 `mini` 压缩分叉的实时线缆前缀逐字节一致（支持 Responses 输入与 Anthropic 尾部 system 分叉）；打通按准入条件装配提示词/工具，通过宿主私有 `HOST_TOOL_REMINDERS` 通道延迟加载嵌套 `AGENTS.md`/`CLAUDE.md` 并转义不可信工具提醒；新增基于 diff 的提示词分段变更通知与 `full`/`sparse`/`one-shot` 计划及目标提醒阶段；将循环守卫扩展至 `k=1..5` 周期，新增拒绝重复熔断、轮询 `restartCountAfter` 与持久化 `loop_streak_crop` 回放剥离；加固 `peek_btw_session` 只读隔离（跳过缓存写入、禁用 QuickJS store/load 全局变量、拦截手动压缩与插件命令钩子）；并新增基于缓存输入 Token 下降门控的工具级与 `cache_control` 缓存破坏诊断。
- **ACP 用量/订阅限额快速失败并保留重置时间**：将订阅配额探测与回合内等待解耦，使 ACP 在触发 `usage_limit` 时立即失败，同时保留 3 秒有界配额探测以获取已验证的 `resetAtMs`；无需前置 waiting 事件即可发出 `subscriptionStatus: 'exhausted'` 通知，并在 ACP `session/prompt` 错误中附带结构化 `usage_limit` 载荷（`resetAtMs`、`retryAfterMs`、`providerCode`）；在交互式 TUI 中保留已确认的订阅等待行为，同时修复 `not-subscribed`、`unavailable` 或首次探测抛错时的无限重试问题。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.12 · 2026-12-20

- **长耗时后台命令与工具等待期间的自动 KV 提示词缓存保活**：新增 `background` 缓存预热模式（设为 `NCODE_CACHE_WARMING` 默认值），在长耗时回合内工具调用期间以及回合结束后仍有后台任务（自动转后台或显式后台 `bash` 命令、后台子代理）持续运行时，通过旁路 1-token 刷新维持服务端提示词缓存热度；一旦会话无活跃后台任务或最后一个后台任务结束即立刻停止，避免空闲浪费。
- **全链路缓存预热接线与安全隔离加固**：打通 `SessionCacheWarming` 贯穿 `HarnessProductPolicy`、`createTurnExecutor`、`LocalAgentTurnRunner`、`GatewayTurnRunner`、`LocalBackgroundTaskService` 会话级活跃任务计数以及 `LocalModelResolver`（保留模型目录与配置中的 `cost` 及 `promptCache` 分级）；为未声明目录 TTL 的路由（如 MiniMax 托管 `DeepSeek-Flash` / `MiniMax-M4`、OpenAI、DeepSeek、Gemini 等）增加基于实测缓存命中与正收益/Token 下限的自适应保活与自动熔断；剥离调用级内部 Symbol（含 `LLM_RETRY_CALL_IDENTITY`）防止动态输出上限放大 1-token 预热请求，使预热请求绕过持久化请求回执、上下文用量追踪与回合级 payload 观察器，并为 `cache_warm` 持久化用量条目补齐会话前缀以确保 `--no-daemon` 嵌入式运行无报错落盘。
- **Python SDK 测试对齐**：更新 `code-sdk-python` 中缺失 CLI 报错断言以匹配 `ncode/mcode` 文案。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.11 · 2026-12-19

- **统一会话请求模板、KV 缓存架构修复与真实 HTTP 线缆验证**：引入单一不可变 `SessionRequestTemplate` 与显式的前缀共享（`deriveForkedRequest`）/ 隔离（`deriveIsolatedRequest`）构造路径，贯穿所有压缩分支、顾问咨询与辅助调用；同模型压缩完整保留当前会话推理强度（含 `xhigh`/`max`）、`cacheRetention`、系统提示词、工具列表与会话路由头，同时剥离追加压缩指令上的 `cache_control` 写入并保护预算式思考输出上限；根治 `withHeaders` 静态闭包“复活”被清理请求头的问题，确保专用压缩模型、同模型隔离压缩、验证器及带 `:advisor` 后缀的顾问请求绝不泄漏裸主会话头；在场景测试框架中新增有状态 HTTP 线缆 KV 缓存模拟预言机与 `kv-cache-invariants` 端到端回归套件（覆盖 OpenAI 与 Anthropic 线缆格式）。
- **精简四档提示词体系（`full`、`deep`、`core`、`mini`）并移除伴随式 Thinker**：彻底移除伴随式 Thinker 第二会话运行时（`/thinker`、`/stages`、Thinker 专属顾问模式等约 2.67 万行冗余复杂度），同步移除遗留桌面端 `--prompt-mode`（`coding`/`work`）模板与未使用的 `lightweight` 档位（保留静默只读兼容逻辑，确保旧会话与旧配置正常打开）；按 Oppi/DeepSeek 实践精简 `core`（`Build`，约 260 Token）提示词，新增专属 `deep`（`Deep`，约 355 Token）深度验证规则，根据交互式 TUI 与非交互式 `exec`/ACP 自动切换引导语，并将 `Build` 模式调整为 400K 窗口下的独立 `DeepSeek-Flash`（`xhigh`，关闭顾问）。
- **统一自动压缩截断深度、85% 自适应曲线与阻塞兜底**：将浮动自适应压缩上限提升至 85% 并保留 60K 余量（`400K`：`70%→85%`，`1M`：`79%→85%`）；解耦近期原文保留深度与后台准备时机（`Auto` 默认在交互式 TUI 后台预压缩实现零等待切换，在 ACP/`exec` 中按切换时机同步压缩以消除空跑，两者保持一致的近期原文窗口）；当阻塞压缩扩展尾部会纳入超大历史消息导致无法降至阈值以下时，自动回退到基础 `keepRecentTokens` 且不产生多余模型调用。
- **TUI 渲染引擎全面升级（适配 Pi `5262a58d` / 1.10.0）与精简 `/context`**：移植 Pi 新版终端层、常规屏与全屏备用缓冲区、滚动与重排锚点、Markdown/CJK 渲染、编辑器与流式写入优化（实测 PTY 滚动提速 17–23 倍，流式输出与缩放提速 2–3 倍）；将 `/context` 精简为无冗余标签页的单屏总览，在顾问实际触发复核前隐藏活跃上下文条目，并将自动压缩缓冲格由刺眼亮黄调整为柔和中性色。
- **工具体验、参数规范与失败诊断升级**：统一 `read`/`write` 规范参数为 `file_path`（透明兼容 `path` 别名）及 `grep` 为 `ignore_case`（透明兼容 `ignoreCase`），新增安全标量字符串自动类型转换与 `bash` 可选 `workdir` 参数（含完整权限边界校验）；将 `edit`/`apply_patch`/`write` 返回精简为基于统计验证最优的行号区间 + `(+A/-D)` 摘要（仅 `replace_all` 附带限长预览）；新增确定性 `edit` 失败诊断（重复匹配展示最多 10 个起始行号、检测新文本是否已应用、限长最近匹配片段）、清晰的 `read` 目录报错与同目录窄范围拼写/后缀提示、媒体文件路径标注、`\r` 进度条折叠、1/3 头部 + 2/3 尾部截断与可执行 `bash` 超时提示，以及工作区内部相对 `..` 路径在 `glob` 与 `bash` `cd`/`pushd` 中的安全放行。
- **托管内容安全默认切换至网关侧审查**：托管回合默认使用服务端网关内容审查，避免客户端额外 HTTP 往返，并加固超时重试预算与中止信号透传。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0（含 Pi `5262a58d` / 1.10.0 TUI 引擎适配）。

## 0.5.10 · 2026-12-18

- **交互式 `/autocompact` 配置面板、实时压缩缓冲状态与 ACP 主动压缩**：新增 `/autocompact`（别名 `/auto-compact`，支持 `adaptive | swap-only | off` 快捷参数），内置锚定当前模型真实上下文窗口的 `Before` / `After` 分段压缩示意图，支持切换压缩模式（`Adaptive (bg + swap)`、`Swap only`、`Off`）、自定义后台/切换阈值（自动遵守 40% 准入跑道上限）、近期尾部保留预算、原样保留用户消息开关、面板内恢复默认及持久化写入 `config.yaml`；将后台主动压缩在 ACP 与无头运行中也设为默认开启（可通过 `NCODE_COMPACTION_MODE` / `MCODE_COMPACTION_MODE` 统一控制），并在 TUI 状态栏与 `/context` 中实时展示压缩缓冲进度（准备中 `◌ bg Nst…`、就绪倒计时 `⛝ Nst ●●○○ ⇄`）。
- **DeepSeek Harness 压缩阈值曲线、输出余量防护与截断恢复**：采用 DeepSeek Harness 自适应压缩阈值曲线（`min(0.80 * W, W - 65_536)`，小窗口余量上限 35%——例如 `400K` 为 `65%→80%`、`1M` 为 `74%→80%`、`200K` 为 `52%→67%`）；在 `context-wire` 还原时完整保留服务商规范的 `usage`、`stopReason` 与 `timestamp`；新增发包前输出余量守卫，在预计输出预算将被饿死时预先触发阻塞压缩；将异常兜底由 1-token 且关闭推理改为保留推理的安全最小预算；将 `stopReason === 'length'` 与空回复提醒解耦，并接入 Pi 的 `isRecoverableLength` 输出预算不足压缩重试机制（不改动推理强度）。
- **顾问 `verify` 模式、全新 `/advisor` 配置弹窗与精简复核指令**：在 CLI、ACP、SDK 与 `/advisor` 中新增 `verify` 顾问模式（保留按需调用 `advisor` 工具，并在自上次顾问咨询后执行过工具步骤时于回合交付前自动进行强制终检，复用工具系统提示词以维持 KV 缓存命中）；`/advisor` 直接打开配置弹窗，提供 `Advisor joins`（`When model asks` 与支持调整步数间隔的 `Regular reviews`）以及带用量提示的 `Pre-finish verify` 开关；自动将顾问上下文窗口锚定至不小于当前工作会话窗口；将顾问提示词精简为 100 词以内的编号行动建议（并增加单回合调用预算与重复调用抑制）；在状态栏展示顾问推理强度与 `verify` / 定期复核徽标，并修复关闭顾问时状态栏未能即时移除的问题。
- **内置模式更新与推理强度界面打磨**：将内置 `deep` 模式升级为 `DeepSeek-Flash`（`max`，1M 窗口）搭配 `verify` 模式下的 `MiniMax-M4`（`max`）顾问，将 `build` 模式工作与顾问窗口统一为 400K，并将模式的 `advisorMode` 贯通至 TUI、`exec` 与 CLI 启动；状态栏推理强度改为干净的桌面版纯文字配色层级（移除多余图标与背景色块），在 `/mode` 表格中高亮推理强度、提示词档位与窗口列，并在 `/model` 推理强度滑块中始终将 `default` 保持在最左侧。
- **`/sessions` 会话管理器指标升级**：批量加载各会话的回合数、上下文占用、磁盘体积与美元费用（含顾问与压缩等辅助调用用量），在 `/sessions` 列表中对齐展示回合数与费用列，并在右侧详情面板展示体积、上下文 Token、提问/回合数与费用。
- **状态栏与 `/context` 细节修复**：新增仅在开启时显示的 `ptc`（`ƒ PTC`）状态栏条目（关闭或轻量模式下自动隐藏）；在 `/statusline` 中为 `model-with-reasoning`/`model` 及 `context-meter`/`context-remaining` 施加互斥约束（同时对手动编辑的配置自动去重），修复切换 `context-remaining`、`token-quota`、`ptc` 等条目时双行状态栏预览未及时重绘的问题；并在 `/context` 斜杠命令提示与参数补全中隐藏未启用的 `thinker` / `advisor` 标签页。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0。

## 0.5.9 · 2026-12-17

- **升级后自动回收旧版本空闲守护进程**：在 `daemon.json` 与 `daemon.status` 中记录真实的 CLI 构建标识（`buildId`），并在 CLI 启动及 `ncode update` 完成后自动平滑重启版本落后的空闲 `ncoded` 守护进程（若有活跃回合则保守跳过），避免新版 CLI 继续沿用旧守护进程的工具集与运行时行为。
- **修复 `core` / `mini` 上下文统计并精简 `/context` 面板**：为 `build`、`explore` 与 `fast` 模式恢复基于服务商真实用量的 `ContextUsageTurnTracker` 上下文统计，使 `/context`、底部状态栏与自动压缩阈值准确显示真实 Token 占用（不再停留在 `0/1M (0%)`）；同时 `/context` 面板与标签页仅展示当前会话真正启用的上下文（未启用或未触发时隐藏 Thinker 与 Advisor 标签及条目）。
- **重构双行对齐 TUI 状态栏与推理强度视觉体系**：将标准状态栏整合为紧凑平衡的双行布局，右侧对齐展示 `5h` 与 `Wk` 节奏配额条，在宽度允许时自动对齐第二行上下文前的垂直分隔线 `│`；将提示词档位改为直观标识（`◈ build · ≡ core prompt`、`◈ fast · ≡ mini prompt`），将上下文图标替换为更贴合记忆栈语义的 `⛁`，并采用桌面版 MiniMax Code 配色为各档推理强度提供渐变图标与颜色（`○ off`、`◌ minimal`、`◔ low`、`◑ medium`、`◕ high`、`● xhigh`、`◆ max`）。
- **实时与结算顾问调用负载遥测**：在顾问模型响应之前即流式上报并展示顾问模型名、序列化负载大小（KB）、估算 Token 数与发送的消息/步数（同步显示在历史记录行与底部活动行）；响应完成后更新为真实输入 Token、缓存命中率、输出 Token 与负载 KB（遇到溢出或报错时仍保留已发送体量信息）。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0。

## 0.5.8 · 2026-12-17

- **只读工具并发波次与写入屏障**：在 Pi 代理循环与持久化前台回合中按写入/Shell 屏障拆分多工具批次，使相邻的只读调用（`read`、`glob`、`grep`、`web_search`、`web_fetch`、`tool_search`、`cron_read`）以最高 10 并发成波执行，在避免写竞争的同时显著加速多文件调研，并严格保持模型顺序的结果回传与回合中引导能力。
- **原子化多文件 `apply_patch` 工具**：新增兼容 Codex / DeepSeek 语法的 `apply_patch` 工具（`input` 参数），支持单次补丁完成文件新增、修改、移动与删除，采用先全量校验再提交的两阶段机制（补丁校验失败时零字节写入）、保留 UTF-8 BOM 与 CRLF/LF 换行符，并内置四阶段模糊 hunk 匹配；在 `full` 与 `core` 提示词档位（及 `run_code` PTC）中随 `edit` 一同启用，在 `mini` 模式与只读子代理中保持关闭以控制上下文开销。
- **更稳健的 PTC（`run_code`）错误处理与兄弟调用清理**：跨 QuickJS 沙箱桥接保留带类型的 `ToolCallError`（支持 `.toolName` 与 `instanceof ToolCallError`），让脚本可直接通过 `try/catch` 优雅处理单个子工具失败；同时在串行子调用失败后延迟触发队列调度并延长收尾等待窗口，确保未捕获的 `Promise.all` 拒绝能在排队中的后续串行调用启动副作用前将其干净取消。
- **更清晰的 DeepSeek 与强制思考模型选项**：在 `/model`、`/effort`、BYOK 服务商预设及无头 `--effort` 中，自动隐藏 DeepSeek 推理路由与显式 `forced_on` 模型的禁用推理选项（`off`/`none`）及合成的「关闭思考」开关，防止误关思考导致回答质量骤降，同时保持已有会话记录与非推理模型（如 `deepseek-chat`）不受影响。
- **更安全的 `ncode update` 自更新保护**：在执行 npm / pnpm / yarn / bun 全局更新或前缀更新前，预先校验目标文件系统至少剩余 200 MB 可用空间；若包管理器在安装中途失败导致状态损坏，自动给出清晰的恢复与重装命令。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0。

## 0.5.7 · 2026-12-17

- 将内置 `default` 与 `build` 模式中的 `DeepSeek-Flash` 推理强度提升至 `xhigh`（`explore` 保持 `high`、`fast` 保持 `low`、`deep` 保持 `MiniMax-M4 max`）；将中途 `/mode` 切换确认简化为默认原地切换的「是 / 否」缓存重置提示，并在确认后直接对当前会话应用完整模式设置（模型、推理强度、上下文窗口、顾问、提示词层级与 PTC），不再静默新建会话。
- 根据本地 IANA 时区自动推断默认 MiniMax 区域（中国大陆为 `cn`，其余地区为 `en`），在 `/login` 区域选择器中优先显示当前或推断区域，切换区域时自动优雅停止空闲的跨区守护进程，并在未启用 Thinker 时恢复 TUI 状态栏中的上下文进度条与带时间刻度的 `5h` / `Wk` 配额条。
- 在交互式 TUI 之外（ACP 与无头 `exec` 模式）默认关闭后台主动压缩（显式配置除外），并将 1M 上下文窗口的阻塞压缩阈值统一调整为 90%。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.8 功能与修复），内置 Pi 1.9.0。

## 0.5.6 · 2026-12-16

- 修复 `ncode update` 在无安装清单时对前缀安装目录的判定逻辑，仅将 `~/.ncode/install`、`~/.ncode` 与旧版 `~/.minimax-code` 识别为前缀安装，避免误判其它名为 `install` 的 npm 前缀目录。
- 包含 `0.5.5` 中的 `~/.ncode/profiles/` 目录隔离、`NCODE_*` 环境变量及品牌文档更新。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.5.5 · 2026-12-16

- 将 Ncode 全部运行时状态迁移至独立的 `~/.ncode` 目录（可通过 `NCODE_HOME` 覆盖），以互不重叠的兄弟目录管理配置档案（`~/.ncode/profiles/default`、`~/.ncode/profiles/<name>`），并统一收口各档案的持久化与守护进程根目录（`<profileDir>/durable`）、自定义数据目录控制根（`~/.ncode/durable/dd-<hash>`）、OAuth 代理套接字目录（`~/.ncode/run`）及 ACP/安装缓存目录（`~/.ncode/acp-releases`、`~/.ncode/install`）；移除旧版 `.mavis*` 自动迁移逻辑，并保持 `~/.minimax*` 只读不改动。
- 在 CLI、守护进程、ACP、SDK、日志、上下文压缩、权限、浏览器及运行时配置中全面新增 `NCODE_*` 与 `NCODED_*` 主环境变量（如 `NCODE_HOME`、`NCODE_DATA_DIR`、`NCODE_PROFILE`、`NCODE_SERVER_MODE`、`NCODE_LOG`、`NCODE_PROVIDER_API_KEY` 等），同时完整保留对旧版 `MINIMAX_*`、`MCODE_*`、`MCODED_*`、`MAVIS_*` 与 `ARCHON_*` 变量的回退兼容。
- 同步更新服务目录写保护、`glob`/`grep` 私有运行时目录排除及技能搜索优先级（`.ncode/skills` 优先于 `.minimax/skills`），确保 `~/.ncode` 下各兄弟档案严格隔离。
- 在 `docs/brand/README.md` 新增 Ncode 品牌视觉符号、吉祥物设定与上游联动说明。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.5.4 · 2026-12-16

- 将 TUI 历史记录中的上下文压缩提示重构为全宽居中分隔横幅（`─── ◆ Context compacted ───`），并在下方居中展示压缩的模型步数、压缩前后上下文 Token、摘要体量、压缩比例与耗时（`took Xs`），同时支持进行中（`◇ Compacting context`）与失败原因展示。
- 同步上游 MiniMax Code `main`（`787f87af`），完整保留上游 Git 历史。
- 在 `DrizzleProjectRepository.listPage()` 中采用上游的单次 `LEFT JOIN (... GROUP BY project_id)` 聚合统计，同时保留 Ncode 基于 SQLite 索引的侧边栏分页、`EXISTS ... LIMIT 1` 资格检查与按项目会话预览查询。
- 引入上游 SQLite `EXPLAIN QUERY PLAN` 集成测试（`session-system-project-list-query.integration.test.ts`），同时校验单次目录统计与 Ncode 索引化侧边栏 / 项目重列查询计划，并在 `docs/README.md` 补充上游 `arXiv:2612.13801` 技术报告链接。
- 基于 MCode 0.8.5（已同步至 `787f87af`，含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.5.3 · 2026-12-16

- 将 npm 发布版中的 `ncode update`、TUI `/update` 与启动更新提示完整切换至 npmjs.org 上的 `@niwa-labs/ncode`，支持 `npm`、`pnpm`（含 `.pnpm` 符号链接）、`yarn`、`bun` 及版本化前缀安装；本地源码构建则继续保持安全的源码更新提示。
- 适配前缀更新校验对 `ncode` 启动器及多行 `--version` 输出（`Ncode X.Y.Z`）的识别，并支持预发布版本自动跟随 `@next` 标签。
- 在 `README.md` 与 `README_ZH.md` 顶部增加 `npm install -g @niwa-labs/ncode` 安装代码块，并补充 `ncode update` / `/update` 更新说明。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.5.2 · 2026-12-16

- 移除旧版后台工具输出文本归档器，避免在回合间原地改写历史工具输出导致提示词 KV 缓存失效（与上游 MCode 0.8.5+ 保持一致）。
- 将 Full access（`bypassPermissions`）模式的删除命令防护升级为引号感知解析，修复 `git log --grep='disable\|remove.*tool'` 等带引号参数被误拦的问题，同时继续拦截真实的复合命令、命令替换、包装器载荷与 `find -exec`。
- 优化 PTC（`run_code`）脚本失败后的收尾流程：在定格结果前等待可中止的子调用完成清理，不再把被取消的只读并发子调用误标为 `outcome_unknown`，并补充 `tools.bash` 非零退出码与 `Promise.allSettled` 使用说明。
- 在进行中的回合内实时展示自动上下文压缩状态（活动指示与记录行），修复重新加载历史时丢失压缩统计的问题，并在压缩摘要中展示前后 Token 节省量及压缩的模型步数。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.5.1 · 2026-12-16

- 修复 Full access（`bypassPermissions`）模式下访问 `~/.ssh/config`、`~/.ssh/known_hosts`、`~/.bashrc`、`.git/HEAD` 等非凭据配置路径时仍意外弹出确认框的问题（同时保持私钥、`.env`、`.git/config`、系统机密与运行时私有数据不可绕过），并恢复默认/自动模式下对这些路径的「始终允许」选项。
- 优化权限确认界面与工具中止时的 `Ctrl+C` 体验：首次按 `Ctrl+C` 干净中止当前回合且直接进入二次 `Ctrl+C` 退出状态；被中止的普通工具及 PTC（`run_code`）子调用不再显示为红色失败或泄露原始 `<harness>` 中止标记，而是以柔和的中断状态呈现。
- 将退出时 Token 用量汇总表中的 `Total` 列替换为独立的 `Cache` 列，清晰展示缓存命中 Token 数与命中率（无命中时显示 `0`）。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.5.0 · 2026-12-15

- 破坏性变更：将任务路由统一为 **Modes（模式）**（`/mode`、`--mode <name>`、`config.yaml` 中的 `modes:`），并将系统提示词档位重命名为 **`--prompt full|core|mini`**（全面替换交互式 TUI、`ncode exec`、`ncode acp` 及 TypeScript / Python SDK 中的 `/preset`、`--preset`、`presets:` 与 `--mode standard|coder|mini`，不保留旧别名）。
- 精炼五个内置 MiniMax 模式（`default`、`build`、`deep`、`explore`、`fast`），重绘带固定列对齐及顾问/PTC 高亮的 `/mode` 面板（`MODE`、`PROMPT`、`MODEL`、`CTX`、`EXTRAS`），并端到端修复 `fast`（`mini` + `ptc: true`）与交互式 CLI 启动覆盖在 TUI、`exec` 和 ACP 中的传递。
- 启动欢迎横幅改为按版本首次展示后自动折叠（状态持久化于 `preferences/welcome-seen.json`），后续启动仅保留精简的 `NCODE` 徽标与版本头，完整更新说明随时可通过 `/changelog` 查阅。
- 在仓库 README 中上线 Ncode 全新视觉标识（主视觉横幅、Ncode-chan 吉祥物、扁平矢量徽标以及实拍 `v0.5.0` 终端界面展示）。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.16 · 2026-12-15

- 将 0.4.15 的全部新能力与修复（带推荐 `1M`/`400K` 上下文窗口的任务预设、`coder`/`mini` 上下文模式、智能 PTC 默认抑制、KV 缓存保护与暖缓存分叉子代理、上下文压缩/工具输出准入、扩展的 Advisor 与 Thinker 工作流、统一断流恢复与技能目录打包）作为 0.4.16 发布；v0.4.15 因 Linux CI 上两项测试失败（`structural-guards.test.ts` 硬编码了 macOS `/tmp` -> `/private/tmp` 软链路径，且 `ptc-codemode-parity.test.ts` 在 CI 负载下的 150 ms QuickJS 启动超时过紧）未能发布至 npm。
- 将 `structural-guards.test.ts` 的软链工作区测试改为跨平台实现，放宽 `ptc-codemode-parity.test.ts` 的 QuickJS 启动超时余量，修复 Python SDK 中 5 处超 100 字符的 `ruff` 行宽告警，并优化 README 与包描述。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.15 · 2026-12-15

- 新增专注上下文模式与一键任务预设：引入 `--mode coder`（面向日常开发的精简工程提示词与核心读写/终端/子代理/待办/提问工具，不含 MCP 与 Skills 开销）和 `--mode mini`（极简提示词与核心直调文件/Shell 工具，适合快速代码库浏览与审计）；新增内置 MiniMax 任务路由预设（`pr`、`coder`、`deep`、`explore`、`fast`）并配置推荐上下文窗口（编码与探索预设默认 `1M`，`fast` 使用紧凑 `400K`），同时支持在 `config.yaml` 中通过 `presets:` 自定义或覆盖预设；提供交互式 `/preset` 面板、空闲快捷键 `Alt+P`、状态栏预设与上下文模式标识，并在 TUI、`ncode exec` 与 `ncode acp` 中统一支持 `--preset`（同时支持 ACP 的 `--mode` 及预设驱动的默认模型、推理强度、上下文窗口、顾问与 PTC 启动覆盖）；默认在 `minimax/DeepSeek-Flash` 的 `high` 及以上强度下自动关闭默认 PTC（`run_code`），除非显式启用（`presets.smartPtcDefault`）。
- 强化 KV 提示词缓存保护并新增暖缓存分叉子代理：在 `/model` 与 `/preset` 中为会破坏中途 KV 缓存的切换增加显式确认提示（`/model` 覆盖模型、推理强度、上下文窗口与思考变体变更，`/preset` 提供「新建干净会话」与「原地应用」双选项，可通过 `presets.cacheBreakConfirm` 配置）；新增暖缓存分叉子代理（`task` 工具支持 `fork: true`），完整复用父会话对话前缀、系统提示词、工具声明与模型/强度并内置调用期递归防护；在传输层启用递归键排序的确定性 JSON 序列化（`stableJson`），并新增可选的缓存失效诊断遥测（`NCODE_CACHE_BREAK_TELEMETRY`），在不留存提示词原文的前提下精确定位前缀分叉原因。
- 升级上下文压缩、通用压缩策略与工具输出准入：在上下文压缩时确定性保留首尾原始用户消息并置于摘要之前（跨包传输口径一致），引入自适应窗口阈值与渐进式三阶段溢出恢复；新增通用上下文压缩注册表（`--context-mode raw|graph|fold|tail`、`--compaction`、`--thinker-compaction`）、四标签页 `/context` 检查器（`overview`、`thinker`、`compaction`、`advisor`）以及高层 `--context-preset` 档位（`standard`、`guarded`、`distilled`）；新增基于内容寻址存根与轻量模型语义过滤的工具输出准入机制（`--tool-output-mode raw|stub|filter`，配合 `expand_evidence` 按需展开），并新增结构化重复/震荡调用防护（`--structural-guards`）与可选的 zlib 流式重复熔断器。
- 扩展顾问（Advisor）与伴生 Thinker 工作流：为 `/advisor` 扩展 `tool`、`proactive`、`guarded`、`adaptive` 会话模式、尾部锚定的顾问 KV 缓存前缀、可选审阅输入流（`--advisor-source auto|worker|thinker_raw|evidence`）以及证据/信念账本与提交门控选项（`--advisor-effort`、`--advisor-every-steps`、`--advisor-cooldown-steps`、`--advisor-horizon-steps`、`--advisor-plan-style`、`--advisor-max-calls`）；同步支持可选的伴生 Thinker 阶段跟踪与引导（`--stages off|track|steer`、`--thinker-model`、`--thinker-effort`）及针对规划与回合折叠的 Thinker Advisor 审阅（`--thinker-advisor`、`--thinker-advisor-effort`）。
- 增强流式恢复与技能目录打包可靠性：在无界面 `ncode exec`、`ncode acp` 与 `ncoded` 守护进程间统一流中 `api_error` / `server_error` 断流重试与恢复逻辑（对齐交互式 TUI 韧性，同时保持确定性错误拒绝不重试）；重构 `<available_skills>` 目录渲染，按缓存稳定的来源分组（`Built-in`、`User`、`Agent`、`Project`、`Plugin`）并在双字节/Token 上限内按完整逻辑块与安全子句边界贪心打包，避免接近预算上限时丢失技能触发说明。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.14 · 2026-12-11

- 将 0.4.13 的全部修复与新能力（同模型 `--model`/`-m` 保持提示词缓存、Pi 1.9 下 PTC 完整生命周期与预算、跨源 MCP 重定向敏感头剥离、macOS 软链数据目录 OAuth 规范化、TUI 启动回车排队与退出/横幅修复、飞行记录器诊断及端到端漂移体检工具）作为 0.4.14 发布；v0.4.13 因 `pnpm-lock.yaml` 缺少新增的 `@mavis/logging` 工作区依赖而在 CI `--frozen-lockfile` 校验中未发布至 npm。
- 更新 `pnpm-lock.yaml` 中的工作区 `@mavis/logging` 依赖项，相比 0.4.13 无运行时变更。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.13 · 2026-12-11

- 修复在指定 `--model` / `-m` 但未传 `--effort`（含 `--continue` / `-c` 续聊回合）时破坏提示词缓存的问题：同模型选择现会继承当前会话或默认推理强度，不再跳变到目录默认的最大强度；同时为 `ncode exec` 补齐 `-m` 与 `-c` 短参数。
- 恢复 Pi 1.9 下程序化工具调用（PTC / `run_code`）的完整生命周期与安全对齐：子工具调用统一经由准入校验、权限网关与 Plan Mode 拦截；保留 `beforeToolCall` 替换后的参数与执行计划元数据；真正落实调用总数与沙箱计算时间预算；在 QuickJS 中对带结构化内容的失败子调用按错误拒绝；在恢复挂起调用遇整代理终止时跳过后续兄弟调用；冻结已结算的 PTC 详情；恢复多模态图片透传与超 64 KiB 输出落盘；并在持久化回合结算中接受内容安全与回复对账。
- 加固权限、MCP 传输安全与运行时启动行为：启动时不再改写用户 Shell 配置文件或 PATH；恢复保留 Shell 语义的 `rm` 删除拦截改写，并统一前台与后台 Bash 的会话级删除保护策略；在跨源 MCP HTTP 重定向时剥离敏感与会话传输头（`Authorization`、`Cookie`、`Mcp-Session-Id`、`Last-Event-ID` 及自定义头）；停止级联遇所有权查询失败时按安全拒绝处理；规范化 macOS `/tmp` 等软链数据目录的 OAuth 凭据命名空间；恢复 Node 26 直连 HTTP/2 规避与 60 分钟流式空闲超时。
- 优化交互式 TUI 体验与渲染细节：在本地服务尚未启动完成时按下回车会自动排队并保留加载指示，就绪后自动提交；消除 `--no-daemon` 模式退出时向终端输出原始关闭 `INFO` 日志的问题；修复退出时覆盖输入框占位符首字母的问题；适配 `80x24` 终端下普通与全屏模式的欢迎横幅完整展示；恢复 `/suggestions` 控制与 Plan Review 全屏浏览（`Ctrl+O`），修复窄屏换行与历史分页上限，并在会话由其他进程持有时保留本地草稿。
- 新增可选的结构化飞行记录器诊断模式（`NCODE_FLIGHT_RECORDER`），自动脱敏凭据与 Base64 载荷并覆盖运行时、PTC、权限、模型重试、压缩、MCP 重定向与 TUI 状态；配套建立基于真实编译产物的混沌故障、跨源 MCP 与 `@xterm/headless` PTY 端到端测试套件、行为基线软漂移告警与独立发布前 M4 体检命令（`pnpm checkup:m4`）。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.12 · 2026-12-10

- 将 0.4.9–0.4.11 的全部升级与修复（Pi 1.9.0、守护进程与 `--no-daemon` 统一持久化回合引擎、回合中断修复、重写后的文档以及完整的 npm 包 README）作为 0.4.12 发布；因发布安装矩阵移除托管 macOS runner（CI 仅等待 Linux Node 矩阵，macOS 安装校验改为打标签前在本地 macOS 运行），v0.4.11 未发布至 npm。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.11 · 2026-12-10

- 在发布的 npm 包中直接打包重写后的完整 `README.md`（自动将相对路径的徽章图片与文档链接转换为 GitHub 绝对链接，使 npmjs.com 包主页展示完整说明而非简陋的占位文本），并将 0.4.9–0.4.10 的全部升级与修复（Pi 1.9.0、守护进程与 `--no-daemon` 统一持久化回合引擎、回合中断修复以及重写后的文档）作为 0.4.11 发布。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.10 · 2026-12-10

- 将 0.4.9 的全部升级与修复（Pi 1.9.0、守护进程与 `--no-daemon` 统一持久化回合引擎、回合中断修复以及重写后的 README 与架构文档）作为 0.4.10 发布以保持已有标签不可变；v0.4.9 因根包描述缺少发布清单测试校验的 `Niwa Labs` 标识而未发布至 npm。
- 在根包描述中补充 `by Niwa Labs`，相比 0.4.9 无运行时变更。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.9 · 2026-12-10

- 将内置 Pi、Pi Durable 与 Chord 从 1.8.0 升级至 1.9.0，引入更新后的模型服务适配器（含 `google-interactions`）、全新 45 家服务商模型目录、`pi-codemode` 工具发现与排序改进及持久化/Chord 稳定性修复，同时完整保留 Ncode/MiniMax 本地补丁并移除上游 Pi 专用的 Google OAuth 客户端凭据字面量。
- 统一 `--no-daemon` 与 `MCODE_HISTORY_PROVIDER=jsonl` 模式至与 `ncoded` 守护进程一致的 `pi-durable` `NativeForeground`（`GenerationTask` + `ToolTask`）回合执行引擎：每次回合在独立的内存临时 Harness 中运行并在结束时释放，与运行中的守护进程零锁冲突，且长会话不累积额外内存。
- 修复守护进程与 `--no-daemon` 模式下的回合中断处理：在工具执行中途取消时正确补发已落盘的 `tool_execution_end`、`toolResult` 与 `turn_end` 事件以保留已完成工具结果的显示历史，避免流式中断后重复生成空白失败条目，重置每轮状态，并支持解析动态新增的工具。
- 重写中英文 README 并对齐架构文档，突出 Ncode 的本地持久化运行时与面向 Niwa 等编排客户端的深度扩展 ACP 控制平面。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.9.0。

## 0.4.8 · 2026-12-10

- 修复大型工作区下 SQLite 侧边栏项目列表卡顿数十秒的问题：为侧边栏项目排序与按项目查询根会话添加复合索引，使用 `EXISTS` 短路过滤条件，并用按项目索引查询替换未命中索引的预览窗口 CTE（在 3,961 个项目 / 11,271 条会话的真实数据库上，单次查询从约 22–31 秒降至 10–15 毫秒，提速超过 1,400 倍）。
- 修复 Bunny 协调工具与守护进程 RPC 稳定性问题：修复 `backgroundTasks.list()` 返回形态不匹配导致的任务结论写入、未关闭任务列表与事项上下文写入后刷新报错（`Cannot read properties of undefined (reading 'some')`），保护事项上下文写入避免辅助查询异常掩盖已落盘的新版本，剔除守护进程 RPC 尾部 `undefined` 参数以消除周期性 `Invalid assignment limit` 报错，并在退出恢复提示中保留 `--bunny` 选项。
- 修复 macOS 截图拖拽发送体验：在乐观用户消息与服务端回放对账时规范化 Unicode 不间断空格与 NFD 文件名，消除拖拽截图后消息在对话流中重复显示的问题；在实时 SSE 附件帧中保留 `sizeBytes`、`assetId` 与 `desktopPath`，并支持 `file://` URI、带引号多文件拖拽及 macOS 悬浮截图临时路径。
- 修复开启 `MCODE_DISABLE_TELEMETRY=1` 时离线 BYOK 安装包校验失败的问题，并将 0.4.5–0.4.7 的全部累计能力与修复随 0.4.8 一同发布至 npm（v0.4.6 与 v0.4.7 未发布至 npm）。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.8.0。

## 0.4.7 · 2026-12-10

- 将 0.4.6 的全部能力与修复（包含未发布的 0.4.5 改动）作为 0.4.7 发布以保持已有发布标签不可变；v0.4.6 因 Linux CI 离线 ACP 场景测试中后台异步标题审阅请求产生竞态而未发布至 npm。
- 在离线场景测试套件的主回合断言中过滤异步后台会话标题生成与审阅请求，相比 0.4.6 无运行时变更。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.8.0。

## 0.4.6 · 2026-12-10

- 新增 Bunny 协调模式：可通过 `ncode --bunny`（仅对当前进程生效，不修改 `config.yaml`，同时兼容本地与 `ncoded` 守护进程模式）或 `MCODE_TUI_DEFAULT_AGENT=bunny` 直接进入 Bunny 主对话，内置 `/new-bunny` 原地重置上下文、`/space` 工作线切换、`/library` 交付产物浏览、派发任务会话查看，以及按任务可选覆盖模型与推理强度。
- 在交互式 TUI、`ncode exec`、ACP 与 `ncoded` 守护进程模式下默认开启程序化工具调用（PTC），同步启用可复用 `run_code` 脚本（`beta.ptcScripts`）与会话级 `store`/`load` 存储（`beta.ptcStore`），并新增 `--no-ptc` 用于单进程强制直调工具。修复 PTC 上下文压缩恢复提示泄露至可见对话、消除 `task_output` 无进展空轮询，并确保直调回退至 PTC 子工具时同样执行检查点与 Shell 安全策略。
- 新增交互式 `/skills` 技能管理面板：可直接在 TUI 中浏览、筛选、刷新并开关独立的用户与工作区技能（在并发会话与 `ncoded` 间安全持久化，插件托管技能引导至 `/plugins`，并实时同步斜杠命令补全），同时禁止已停用的技能通过 `tool_search` 解锁工具。
- 升级 `/advisor` 顾问模式与上下文压缩控制：`/advisor` 回车直达模型选择器，`/settings` 新增全局 `Advisor` 开关，自动选用顾问模型的最大上下文窗口（省去额外选择步骤），并支持主动式过程与交付前审阅（`advisor.mode: proactive`），优化提示词缓存复用与缓存读取统计（且不计入主会话累计 Token）。新增独立压缩模型配置（`compaction.model` 与 `compaction.modelMode`）、历史接近上限切向更大窗口模型时的无状态瘦身，以及跨升级与切换模型时自动清理过期模型参数。
- 增强 ACP 编辑器集成：新增 `mcode/session/btw` 并发旁路问答，可基于父会话最新已提交节点随时提问（主回合运行中也可），回答不写入主历史且不阻塞回合收尾；为 `ncode acp` 新增 `--profile`（或 `MINIMAX_PROFILE`）与 `--ptc` / `--no-ptc` 选项，暴露可选的 `contextWindow` 会话配置项与用量元数据，并消除并发写入时的 `database is locked` 报错。
- 强化安全、隐私与权限防护：在启动 Bash 与 stdio MCP 子进程前清理敏感凭据环境变量（同时保留显式配置的服务器 `env` 覆盖）；为 `web_fetch` 增加公网向私网重定向的 SSRF 防护，同时在 Auto 模式下自动放行公网 `web_fetch` 请求；文件检索工具（`glob` 与 `grep`）自动排除 Ncode 运行时数据目录与 `~/.minimax`，避免检索上级目录时触发多余权限提示。使启动更新与后台网络检查遵循 `MCODE_OFFLINE`、`DO_NOT_TRACK` 与 `MCODE_DISABLE_TELEMETRY`，移除旧版托管安装器更新路径与远程加密提示词拉取，为 BYOK 与 API Key 模型跳过内容安全审查，并防止并发权限审批回复相互竞争。
- 提升模型请求、流式输出与工具稳定性：在回合执行与上下文压缩中遵循服务商 `Retry-After` 与限流重置响应头，自动重置仅输出思考即中断的回合，不再将恢复后的正常流式耗时计入重试窗口，检测失控的工具调用参数重复循环，并在保留 HTTP 5xx 重试的同时，对托管账号的 `40321` 封控错误立即停止重试并展示申诉指引。修复畸形 WebP/JPEG EXIF 图片导致的卡死（增加 60 秒独立工作线程超时），避免测量超大对话历史触发内存崩溃，修复跨模型工具调用后带图消息触发 BYOK Gemini `thought_signature` 报错，并将 `bash` 工具超时统一为毫秒单位（`timeout_ms`，显式后台命令最长支持 24 小时）。
- 增强认证、会话与 `ncoded` 守护进程可靠性：加固 OAuth 令牌刷新与凭据写入，抵御多进程竞争、并发轮换、已吊销刷新令牌、孤儿登录租约及磁盘空间不足，并在繁忙时段与重连后保持 MCP 连接健康。防止守护进程空闲排空打断运行中的后台任务，`ncode daemon stop` 完整等待锁释放，无 5 小时额度上限的套餐在 `/status` 与 `/usage` 中隐藏 5 小时额度行，同模型子代理继承父会话的 1M 上下文窗口与思考强度，并修复 `/context` 快照字段兼容及系统临时目录不可写导致的 SQLite 故障。
- 基于 MCode 0.8.5（含精选的 0.8.6–0.8.7 功能与修复），内置 Pi 1.8.0。本版本是自 0.4.4 以来的首个 npm 发布版本，取代未发布的 v0.4.5 标签并包含其中的改动。

## 0.4.5 · 2026-12-09

- 基于守护进程 `session-ownership` 通知在 TUI 状态栏中明确展示非主控窗口状态（包括另一窗口持有待处理问题或权限审批的情况），在断开连接或回放缺口时清除过期的所有权状态，并在非主控窗口打开会话时跳过重复的交互弹窗。
- 当新的直接用户回合开始时自动取代过期的普通待处理 `ask_user` 问卷（保留受管/计划与目标问卷不变），并在 TTL 过期及缺失会话清理时补发遗漏的关闭事件。
- 改进受阻引导（steer）的自愈恢复与更清晰的可操作提示（区分待处理问题与权限审批，并标明是否由其他窗口持有决策），在受阻回合及重连/回放缺口后恢复兜底交互，并隔离离线场景测试使 `logout` 场景不再拉起宿主机浏览器。
- 基于 MCode 0.8.0（含精选的 0.8.3 `mcode-tools`、技能与 ACP 更新），内置 Pi 1.8.0。

## 0.4.4 · 2026-12-05

- 将 0.4.3 的全部修复与离线场景测试套件作为 0.4.4 发布，保持已有发布标签不可变；由于自动化密钥扫描标记了离线测试中的合成 OAuth 令牌占位符，v0.4.3 未发布至 npm。
- 在密钥扫描配置中为这 4 个合成测试占位符添加精确白名单条目，相比 0.4.3 无运行时变更。
- 基于 MCode 0.8.0（含精选的 0.8.3 `mcode-tools`、技能与 ACP 更新），内置 Pi 1.8.0。

## 0.4.3 · 2026-12-05

- 保护硬件支持与旧版 SSH 私钥（`id_ecdsa_sk`、`id_ed25519_sk`、`id_xmss`、`identity`），在绕过模式下读取时仍需确认，同时保持对应的 `.pub` 公钥（含 `identity.pub`）可读。分叉会话（包括通过 ACP 分叉）现在会继承父会话的权限模式与回合后锁定状态，不再回退为默认自动模式。
- 将各会话的权限模式（含回合后锁定状态）与程序化工具调用（`/ptc`）覆盖设置持久化到本地会话状态，使其在 `ncoded` 重启后得以保留，并在删除会话时一并清理。作为安全保护，加载或恢复未显式指定权限模式的空闲 ACP 会话时仍会重置为默认模式。此外，ACP 中的 `/model` 现在仅更新当前会话，不再覆盖后续新建会话的全局默认模型；同一客户端内各会话的 `/ptc` 开关也保持相互隔离。
- 在守护进程与 `--no-daemon` 模式下，当云端插件同步收到 HTTP 401 响应时自动刷新过期或已吊销的 OAuth 令牌并重试，不再返回空目录。在运行中的 `ncoded` 守护进程上退出并重新登录同一账号时，现在会重新同步插件目录与状态，同时保持切换账号时的状态隔离，并在同一登录会话的令牌刷新时避免多余的全量同步。
- 对齐无头 `ncode exec`、`--no-daemon` 与守护进程模式的行为。在 `ncoded` 下运行非交互式 `exec` 及其委派的子任务时，遇到权限提示现在会自动拒绝而不再挂起，且不影响其他交互式会话。在标准守护进程已运行时若为 `exec` 指定非默认 `--prompt-mode`，现在改为进程内执行以确保所选提示词模式生效。当默认 `config.yaml` 损坏或缺少默认模型时，`--no-daemon` 现在采用与守护进程一致的内置默认模型回退逻辑以保持退出码一致，显式指定的配置文件与有效的自定义提供商不受影响。
- 修复 `ncoded` 的环境变量透传、`mcode-tools` 代理启动与并发重启问题。通过已运行守护进程执行的 Shell 命令现在会接收客户端会话的环境变量（仍会过滤保留的内部前缀）。连接到 `ncoded` 的 CLI 与 ACP 客户端不再启动重复的本地 `mcode-tools` 代理服务，守护进程本身与 `--no-daemon` 模式继续正常启动。重启 `ncoded` 时，若重连的客户端同时启动了替代守护进程，现在会等待其就绪而不再立即失败。
- 新增离线端到端场景测试套件并接入仓库的 macOS 与 Linux 验证流水线，无需在线模型调用即可覆盖已构建 CLI 的守护进程与 `--no-daemon` 模式、ACP、权限、云端身份与插件同步及命令行参数。
- 基于 MCode 0.8.0（含精选的 0.8.3 `mcode-tools`、技能与 ACP 更新），内置 Pi 1.8.0。

## 0.4.2 · 2026-12-05

- 将 ACP 模型发现与切换能力对齐 MiniMax Code 0.8.3：新增 `session/set_model`，在会话创建、加载、恢复、分叉与切换模型响应中返回完整的 `models` 载荷（`currentModelId` 与 `availableModels`），在 `models` 与 `configOptions` 中统一输出规范化的 `<providerId>/<modelId>[#<variant>]` 标识，折叠冗余的单变体后缀，并支持 `thinkingEffort` / `effort` / `thought_level` 别名，同时在输入端保持对旧版 `m:...` 与无歧义简写模型 ID 的兼容解析。
- 将内置 `mcode-tools` 从 `0.0.4` 升级至 `0.0.6`（提取自锁定的 `@minimax-ai/code@0.8.3` 包），并移植经验证可用的 MiniMax Code 0.8.3 内置技能（`skill-management` 与 `windows-tool-bootstrap`），同步更新 `mcode-tools-master`、`skill-creator` 与 `visual-page` 以适配 Ncode 工具与超时参数。
- 修复后台守护进程（`ncoded`）云端目录请求缺少产品 `appVersion` 的问题，恢复完整官方插件目录（含 `browser-use` 等官方插件），并将内置 `mcode-tools` 的启动错误接入生命周期日志。
- 完善守护进程模式下的按调用与按会话隔离：将 `--ptc` 与 `/ptc on|off` 限制在单个会话内生效（并由分叉、`/btw`、子代理与后台任务继承），不再修改全局守护进程状态；为无头 `exec --permission smart|full|off` 绑定会话级权限模式；并在传入系统提示词覆盖或显式 `exec --config` 时自动切换至 `--no-daemon`。
- 增强权限准确性与安全防护：为会话谱系自身的外部化后台任务输出日志自动授予只读权限，消除多余提示（同时阻止跨会话读取）；将无扩展名的 SSH 私钥（`id_rsa`、`id_dsa`、`id_ecdsa`、`id_ed25519`）归类为不可绕过的凭据文件（保留 `*.pub` 可读）；即使在 `--permission off` 下也保护根目录与各代理的 `permission.json` 规则文件不被写入；并在 `ncode profile list` 中校验本地认证状态与凭据，避免已退出或损坏的配置仍显示为已登录。
- 基于 MCode 0.8.0（含精选的 0.8.3 `mcode-tools`、技能与 ACP 更新），内置 Pi 1.8.0。

## 0.4.1 · 2026-12-05

- 在后台守护进程（`ncoded`）中解析并缓存 MiniMax 账号身份，使已安装的官方插件（如 `image-generation`、`excel`、`pdf`、`word` 与 `video-creater`）、按账号隔离的连接器以及提示词配置在启动时自动加载，在同一登录会话的 OAuth 令牌刷新期间保持可用，在切换账号或退出登录时干净重置，并在临时网络故障后自动重试；同时在 `--no-daemon` 模式下于同一登录的令牌刷新时保留已验证身份。
- 恢复外部化超大工具输出、压缩快照与运行时分配默认工作区的自动只读会话授权（与已加载插件技能目录并存），消除读取运行时自有文件及插件技能参考文档时的多余权限提示（包括 `bypassPermissions` 模式）。
- 在默认关闭 Thinker 模式时彻底移除残留的 Thinker/Worker 痕迹：恢复单栏状态栏与经典 `/context` 视图，隐藏 `/thinker`、`/stages` 以及历史上下文重写提示，停止多余的回合后刷新定时器，并修复实时上下文用量在过期快照上冻结的问题。
- 基于 MCode 0.8.0，内置 Pi 1.8.0。

## 0.4.0 · 2026-12-04

- 完成与 MiniMax Code 0.8.0 的全面同步（在 0.3.0 已合入多项 0.8.0 能力的基础上），并将内置 Pi 运行时升级至 1.8.0。相比 0.3.0 的新增改进包括：支持通过 `@` 或剪贴板附加音频文件（以及从剪贴板粘贴 PDF）供原生支持的模型直接读取、在精简视图中折叠 `run_code` 内较早的嵌套调用、在状态栏按评审状态着色显示 `PR`/`MR` 链接，以及在 Homebrew/Linuxbrew 升级 Node.js 后保持启动器可用。
- 引入 Pi 1.8.0 的模型与稳定性修复：修复 Gemini 3+ 思考签名回放并支持 Gemini 4 `xhigh` 思考强度，对格式异常或仅输出推理的提前结束自动重试，改善 DeepSeek、Bedrock 与 Groq 兼容性，加快大型流式响应的处理速度，增强崩溃时的会话落盘可靠性，并在发送给模型前执行更严格的图片格式校验。
- 默认关闭后台上下文重写与阶段跟踪：新会话默认不发起额外后台调用，也不显示阶段栏，需要时可通过 `--context-mode` 或 `--stages` 开启。开启后，仅在调用工具的任务中生成阶段计划，并在无阶段时自动隐藏阶段栏。
- 修复顾问模式（`/advisor` 与 `--advisor`），使其在会话中可靠启用、在状态栏中展示当前顾问模型，并遵守 `--no-builtin-tools` 与会话级工具限制。
- 修复在后台守护进程下使用 `--ptc` 与 `/ptc` 的问题，使开关程序化工具调用（`run_code`）时的表现与 `--no-daemon` 一致。
- 修复后台守护进程在客户端断线时的会话保持：关闭终端或断开 ACP 客户端不再中止正在进行的回合，重连后可继续接收实时更新，并保持运行中的子代理处于关联状态。
- 修复后台守护进程模式下的 `@` 文件补全与插件会话钩子，并在删除会话时自动关闭其关联的浏览器标签页。
- 在 `ncode --version` 与终端界面中准确显示实际内置的 Ncode、MCode 与 Pi 版本号。
- 基于 MCode 0.8.0，内置 Pi 1.8.0。

## 0.3.0 · 2026-12-03

- 将 Thinker 协同会话、结构化上下文重写（CLI、`ncoded` RPC 与 ACP 透传 `--context-mode` / `--stages`）、PTC（`run_code`）对齐、MCP 渐进式披露以及 MiniMax Code 0.8.0 同步改进合并至 `main` 发布。
- 修复 Pi 1.6 分段系统消息下 `/context` 分类统计为空的问题：通过 `getCurrentSystemMessage` 完整重放系统消息并在 `MESSAGES` 估算中排除系统消息（同时修复 `dynamic-max-tokens` 的输入预算估算）。
- 修复首次完整上下文重写前（`flushCount === 0`）因阶段更新推进 `lastIngestedEntryId` 导致 `flushDelta` 饿死的问题，同时避免向 Thinker 重复投喂已摄取消息。
- 统一 Thinker 所有 rollover 路径（`initStagePlan`、`updateStageProgress`、flush 前/后）在 85% 窗口处使用「原生模型摘要（`maxTokens: 8000`）+ 最新已校验结构化状态」混合检查点，并在请求被中止时立即退出而非触发自修复重试。
- 基于 MCode 0.7.2（含 0.8.0 同步改进），内置 Pi 1.6.0。

## 0.2.3 · 2026-12-02

- 在打开 `/stages` 或 `/context` 时同步更新主界面阶段进度条，并延长回合结束后的上下文刷新轮询。
- 恢复 `/context` 中 Worker 的完整分类统计（`System prompt`、`Memory`、`Tools`、`Skills`、按 `Structured` / `Raw pinned` / `Raw tail` 拆分的 `Messages` 及 `Other`），移除 `/context` 中的 `Stages & steps` 列表，并为 Thinker 上下文网格补充按类型的诚实拆分。
- 将 Thinker 可用上下文窗口从 50% 放宽至 85%（保留 15% 压缩余量），并在 rollover 时结合原生模型摘要与最新已校验的结构化状态。
- 基于 MCode 0.7.2（含 0.8.0 同步改进），内置 Pi 1.6.0。

## 0.2.2 · 2026-12-01

- 修复下一步输入提示（`Suggested next message` / `Tab accept`）安全校验返回值反转问题（`!reviewBlocks(result)`），避免合法提示被误判为 `rejected_safety`。
- 基于 MCode 0.7.2（含 0.8.0 同步改进），内置 Pi 1.6.0。

## 0.2.1 · 2026-12-01

- 将 `--context-mode`（`graph | fold | raw`）与 `--stages`（`steer | track | off`）完整透传至 `ncoded` RPC 及 ACP `_meta` / `configOptions`。
- 为 Thinker 阶段与上下文工具新增自适应严格 Schema 校验及自修复重试，并在 `turn_end` 仅同步收尾阶段进度，不再触发完整上下文重写。
- 统一欢迎界面的 `● Ready` 状态提示与分阶段前导语模板，并修复大图 base64 token 估算偏差与只读会话资源权限提示。
- 基于 MCode 0.7.2（含 0.8.0 同步改进），内置 Pi 1.6.0。

## 0.2.0 · 2026-12-01

- 新增后台 Thinker 协同会话，在 Worker 执行任务的同时持续整理结构化工作记忆：完整保留近期原始对话，并将较早的工具历史压缩为清晰的实时知识图谱（默认 `graph` 模式，也可选更快的分层折叠 `fold` 模式）。
- 自动将每次请求拆分为有序阶段并跟踪完成进度与范围约束，执行过程中实时更新，收到新追问时立即重新规划，并在回合结束时同步收尾。
- 新增 `/thinker` 命令，可独立选择 Thinker 使用的模型和推理强度并持久化保存。
- 升级底部状态栏为双行对齐布局：左侧分别展示 Worker 与 Thinker 的上下文占用、模型及推理强度（含结构化与原始上下文分布），右侧展示带进度标尺的 5 小时与每周配额。
- 在主对话流中以独立卡片展示 Thinker 动态，对齐任务面板中的阶段进度条，新增支持实时刷新的全屏 `/stages` 视图，并在恢复会话时完整还原 Thinker 状态。
- 统一终端提示、更新界面及后台守护进程（`ncoded`）中的 `NCode` 品牌标识。
- 基于 MCode 0.7.2，内置 Pi 1.6.0。

## 0.1.4 · 2026-11-27

- ACP 客户端可以只开放自己指定的内置工具。创建、加载或恢复会话时传入工具列表，列表随会话保存，重启后仍然有效，且只能继续收窄。列表之外的工具在运行前即被拒绝，Ncode 不认识的工具名会在创建会话前被拒绝。带工具列表的会话只能访问客户端提供的 MCP 服务器。新增一个 ACP 方法，用于查看工具列表和会话实际保留的工具。
- 仓库新增 TypeScript SDK，可在 Node.js 代码中启动、流式读取和续跑无界面对话。请从源码目录构建，安装步骤见其 README。
- 回合的结果保存之后，才算完成。断线后，ACP 客户端可以按回合 ID 取回最终回答和结果。
- 每个回合保留主要失败原因。实时报错和之后查到的结果显示同一原因，响应流结束时，明确的失败也不再被笼统的错误取代。
- 重新连接正在运行的回合时，会等待其结果，不再把回合报告为丢失。
- 新版本首次启动时，升级较大的数据目录可能需要几分钟。Ncode 现在最多等待该守护进程 30 分钟，不再重复启动，也不会中途放弃。`ncode daemon restart` 同样会等待。
- 所有守护进程命令都认 `--profile`，放在命令前后均可。重启默认配置档的守护进程时，会以正确的身份重新启动，不会再停掉后没有新的守护进程。
- 会话恢复提示会带上当前使用的配置档。
- 已被正式发布的 MCode 版本打开过的数据目录，升级后不再因启动检查失败。
- 基于 MCode 0.7.2，内置 Pi 1.6.0。

## 0.1.3 · 2026-11-23

- 会话级 stdio MCP 服务器在会话工作目录中启动。
- 发布包在 Linux 和 macOS 上完成安装和运行检查后，才会发布到 npm。
- 基于 MCode 0.7.2，内置 Pi 1.6.0。

## 0.1.2 · 2026-11-22

- ACP 客户端在收到思考内容或部分正文后，仍会收到完整的最终回答，已发送的文本不会重复。
- 基于 MCode 0.7.2，内置 Pi 1.6.0。

## 0.1.1 · 2026-11-22

- 使用 `--no-builtin-tools` 或设置 `MCODE_NO_BUILTIN_TOOLS`，可让 ACP 或 exec 不带任何内置工具。此时模型只能看到 MCP 服务器提供的工具，包括 ACP 创建会话时传入的服务器。`exec review` 不支持该选项。
- ACP 客户端还可传入 `--session-mcp-only`。只有创建或加载会话时提供的 MCP 服务器会被发现和调用，数据目录或工作区中声明的服务器不会启动。
- 这两个选项都让会话在启动它的进程内运行，不经过共享守护进程，因此不会被一个未带这些选项启动的守护进程忽略。
- 新增把 Ncode 用作 Niwa 工作流 ACP 后端的使用指南。
- 基于 MCode 0.7.2，内置 Pi 1.6.0。

## 0.1.0 · 2026-11-22

- Ncode 首个版本。它是 Niwa Labs 基于 MCode 的分支，使用独立的版本序列，只安装一个名为 `ncode` 的命令，并以 `@niwa-labs/ncode` 发布到 npm。`ncode --version` 分行显示 Ncode、MCode 和 Pi 的版本。HTTP 请求以 `ncode/0.1.0` 标识本客户端。
- 本地守护进程为终端、无界面运行和 ACP 运行会话。关闭终端后回合继续运行，可重新连接同一回合，立即补充指令，也可以在子代理工作时把下一条消息加入队列。
- 每个会话有独立保存的历史。已有的 MiniMax Code 历史会按原会话 ID 读取并导入，旧会话可以继续使用。
- 命名配置档各自保存登录信息、设置和会话，两个账号可以同时使用。登录或退出后，运行中的守护进程会同步更新。权限可以按会话设置。
- 登录后打开终端，即可为每个配置档领取一次 MiniMax 当日签到奖励。签到在确认后以及会话恢复后记录。
- ACP 客户端无需接管会话，即可分页查看历史消息、工具结果和摘要，也能查询当前回合和队列。
- 长会话在后台准备摘要，压缩时保留新输入，原始历史仍可回看。
- 消息和工具结果中的图片与文本一起计入上下文大小上限。
- Pi Durable 将后台任务保存在 SQLite 中，守护进程重启后仍可将已完成的结果交给父代理。后台通知不再与排队的用户输入混在一起。
- Pi 升级到 1.6.0。
- 恢复的会话不再重复已经流式发送过的文本。托管的 MiniMax 模型响应默认使用 gzip 压缩。
- 从源码构建的版本保持使用 Niwa Labs 的更新来源，不会被注册表中的 MiniMax 软件包替换。
- 后台 shell 报错会说明缺少沙箱执行器。Code 模式的工作进程会加载随包提供的 QuickJS 模块。已移除过时的深度研究技能。
- 基于 MCode 0.7.2，内置 Pi 1.6.0。

# MCode TUI 更新日志

这里记录 MCode
TUI 正式版中用户能直接感知的重要变化。收录范围以 TUI 用户影响为准，而不是以代码目录为准：

- TUI 本身的功能、交互、显示、兼容性、安装和更新变化；
- Runtime、Agent、Tool、Skill 等共享层中会改变 TUI 行为的变化。

仅内部重构、测试调整，或只影响其他产品界面且不改变 TUI 行为的变化不记录。

## 0.8.5 · 2026-12-07

### 新增功能

- 支持 Bunny 协调 Agent：可通过 `MCODE_TUI_DEFAULT_AGENT=bunny`（或在启用快捷入口的发行版中使用 `mcode --bunny`）进入 Bunny 主对话，内置 `/new-bunny` 原地重置上下文、`/space` 工作线切换、`/library` 交付产物浏览与派发任务会话查看。
- `mcode acp` 新增 `mcode/session/btw`（编辑器侧 `/btw`）旁路问答：基于父会话最新已提交边界在隐藏侧会话中并发回答，主回合运行中也可提问，沿用父会话附件与普通权限策略并自动拒绝 `permission.ask` / `questionnaire.ask` 弹窗；回答不写入主历史，也不阻塞主回合收尾。
- `mcode acp` 支持 `--profile <name>`（或 `MINIMAX_PROFILE`）选择账号与配置 profile，提供 `contextWindow` 上下文窗口配置项与用量元数据，在 `session/new`、`session/load` 与 `session/resume` 中返回结构化 `models` 模型目录（含 `_meta["minimax-code/model"]` 推理与上下文上限元数据），并新增 `session/set_model` 请求支持（兼容 `provider/model[#variant]`、`MiniMax-M4` 等无歧义裸模型 ID 与历史 `m:...` 格式）。
- 交互式 TUI 与 `mcode exec` 在所有构建中默认开启程序化工具调用（PTC）、已保存 `run_code` 脚本（`beta.ptcScripts`）与 `store` / `load` 会话存储（`beta.ptcStore`），新增 `--no-ptc` 单进程直调开关、`config.yaml` 独立压缩模型 `compaction.model` / `compaction.modelMode`（默认 `cache_expired`）以及主动顾问模式（`advisor.mode: proactive`）。

### 体验改进

- 优化 `/advisor` 交互（回车直达模型选择器，补全提供 `model`、`on`、`off`）并在 `/settings` 新增 `Advisor` 全局开关（`advisor.enabled`）；主动顾问模式统一两阶段审阅系统提示词前缀以复用缓存。
- 升级回合执行与上下文压缩的模型请求重试及断流恢复策略（遵循 `Retry-After`、`x-ratelimit-reset-*` / `*-ratelimit-*-reset` 与 `x-should-retry` 响应头，交互式 TUI 在仅思考流中断时自动重置重发），并在历史接近上限切向更大窗口模型时先做一次无状态请求瘦身。
- `bash` 工具在直接调用与 `run_code`（`tools.bash`）中统一改用毫秒单位 `timeout_ms`（显式后台命令最长支持 24 小时 `86400000`）；套餐无 5 小时额度上限时 `/status` 与 `/usage` 隐藏 5 小时额度行；官方托管渠道下会话标题默认使用云端下发的 Flash 模型。

### 问题修复

- 修复 `/context` 未兼容 Runtime `snake_case` 上下文快照字段的问题，并将 SQLite 写事务升级为 `IMMEDIATE` 以修复 `mcode acp` 并发写入报 `database is locked` 的问题。
- 修复新版本刚发布后 `@minimax-ai/code-acp` 因本地旧 npm 缓存元数据报 `ETARGET` / `notarget` 的问题，自动清理临时目录并改用 `--prefer-online` 重试一次。
- 修复 PTC 上下文压缩恢复提示词未以隐藏消息落盘导致前缀分叉的问题，修复 `run_code` 内 `task_output` 空轮询超时（`TASK_POLLING_NO_PROGRESS`）与按任务独立读取游标，禁止已停用 Skills 通过 `tool_search` 解锁工具，并在子代理固定同一 `MiniMax-M4` 模型时继承父会话的 1M 上下文窗口与思考档位。
- 修复流式断流恢复后正常输出耗时继续计入 300 秒重试窗口、会话缓存断点落在末尾单次请求提醒上、跨模型无签名工具调用后带图消息触发 BYOK Gemini `thought_signature` 报错，以及 `advisor` / `advisor_review` 计入主会话累计 Token 统计的问题。
- 修复登录中断残留孤儿设备授权租约、系统临时目录不可写导致本地 SQLite 报错（`PRAGMA temp_store = MEMORY`）、`minimax_api` 路由误报模型替换、同名 Agent 迁移覆盖软链接备份，以及 `lib64/node_modules` 全局安装目录下 `mcode update` 定位错误的问题。

## 0.6.5 · 2026-10-09

### 问题修复

- 修复一轮开头输出速度虚高的问题。上游缓冲后一次性吐出的输出现在会被排除，突发输出落在请求前 10% 区间时不再报出远高于模型真实速度的数值。

## 0.6.4 · 2026-10-08

### 问题修复

- 长对话中上滚阅读时，正文输出改变或移除已进入终端滚动历史的文本，不会再把视口拉回会话开头。最近没有输入时，屏幕原地重绘，完整的历史重建延后到下一次按键；跟随最新输出的读者仍停在底部。
- 上一轮耗时提示、已结束的 `!` Shell 输出块和较早的运行错误等一次性反馈，在后面已有新输出时会保留在对话记录中，不再从对话中间删除，后续内容也不会因此整体错位。
- `cron once --after` 支持 `w`（周）单位，可单独使用，也可与其他单位组合，例如 `1w2d`。

## 0.6.3 · 2026-10-08

### 新增功能

- 启动时可通过 `--system-prompt`、`--system-prompt-file` 替换主 Agent 的系统提示词，或通过 `--append-system-prompt`、`--append-system-prompt-file` 追加内容；交互式 TUI、`exec`、`exec review` 和 ACP 均支持。
- 替换与追加可同时使用，只对当前进程生效，保留运行规则和项目指令，不影响 Task 子 Agent。提示词文件缺失或为空时直接终止启动，不会在缺少该内容的情况下继续运行。
- 可用 `--mode lightweight` 以轻量对话模式创建新会话：只发送精简的对话系统提示词，不发送工具 schema，并省略工作区指令、Skills、memory 块和 MCP schema，因此不能检查或修改本地文件。模式在根会话创建时固定，不能与 `--session` 或 `--continue` 同时使用；子 Agent、`/compact` 与 ACP 仍使用标准上下文。重新打开轻量会话时保留该模式，并在状态栏显示 `Lightweight`。
- 每次模型请求新增首个响应时限与流空闲时限，默认各 300 秒。超过时限的请求会中止并按可重试超时处理，走常规模型请求重试，不再一直等待始终不响应的 Provider。可用 `MCODE_LLM_FIRST_EVENT_TIMEOUT_MS` 和 `MCODE_LLM_STREAM_IDLE_TIMEOUT_MS` 以毫秒覆盖，设为 `0` 表示关闭。

### 体验改进

- 单次模型请求默认最多携带 20 张图片，请求中较早的图片会替换为文字说明，已保存的历史仍保留全部图片；Provider 允许的单次图片数更少时，可在模型上设置 `max_images_per_request`（`api.mistral.ai` 默认为 8）。上下文压缩因图片过多被拒绝时，会改用以文字替代附件的内容重试。
- 图片数量超限、HTTP 400 `invalid_request_error` 等确定性拒绝会直接展示上游原因，不再重试，并建议使用 `/compact` 或 `/new`，而不是 `/retry`。

### 问题修复

- 上滚阅读时，正文输出导致布局收缩（例如回复结束时任务列表收起），不会再把视口拉回会话开头。释放出的行会先留白，历史重建延后到下一次按键。
- Agent 向你提问后，本轮会等待你的回答，不再以可重试的空响应失败结束。
- 响应仍在运行时使用 `/retry`，会提示先停止当前回合，而不是报告没有可重试的失败响应。
- 运行中响应时清除或暂停 Goal，提示会说明当前响应仍在运行、需按 Esc 中断，不再让人以为本轮已经停止。

## 0.6.2 · 2026-10-02

### 问题修复

- `/btw` 侧会话中，在空 Composer 按 Esc 不再提示“再按一次编辑最后一条消息”；侧会话本身不支持 `/edit`。
- 在侧会话和主会话之间来回切换时，主任务 Running/Loading 的计时不再被清零。

## 0.6.1 · 2026-10-01

### 新增功能

- `/btw` 侧会话中支持 `/doctor` 和 `/feedback`。侧会话请求出错时，可以直接在侧会话里检查配置或提交反馈，无需先离开侧会话。

## 0.6.0 · 2026-10-01

### 新增功能

- `/btw` 侧会话中支持 `/retry`。侧会话的模型请求失败且可重试时，可以直接在侧会话里运行 `/retry` 重发最后一条消息，无需先回到主会话。

### 体验改进

- 未选择模型时，官方默认模型改为 `MiniMax-M3.1-Flash-Preview`。
- Goal 标记完成后，Agent 会再写一条最终回复，说明完成了什么、交付物在哪里，不再在状态更新后直接结束。
- 模型提供方的安全拒答不再重试（BYOK 同样适用），直接展示原始错误，并标识为模型提供方拒答。
- 模型请求中出现 TLS 记录校验错误时，会和其他临时网络故障一样自动重试。

### 问题修复

- 修复常规模式下运行过程中界面跳回开头 logo、整段对话重新滚动输出的问题。仍可能变化的内容会先保留在底部栏上方，确定后才写入终端历史。
- 修复 Provider 隐藏 thinking 文本时 `tok/s` 速度虚高的问题；生成时间改为从 thinking 开始计算。
- 修复自动续跑过程中上下文压缩后反复失败的问题。
- 通过 OpenAI 兼容的 Chat Completions Provider 压缩上下文时，不再发送空的 `tools` 列表，避免部分后端返回 HTTP 400。

## 0.5.10 · 2026-09-30

### 问题修复

- 你发送的消息在对话、待执行指令和会话记录查看器中都会按原文显示；`__pycache__`、`*`、行首 `>` 等内容不再被当作 Markdown 改写，末尾的空行也不再显示为多余的空白行。
- 修复 Runtime 已结束运行后 TUI 仍显示运行中的问题；此时按 Enter 会正常发送新消息，不再误当作对已结束运行的 steer，排队消息也不再被卡住。

## 0.5.9 · 2026-09-30

### 新增功能

- 构建模式状态栏新增 `background=N`，表示当前根会话活跃的后台任务数。仍由前台工具调用持有的 Bash 不计入；根 turn 结算后，在新的任务列表返回之前该计数至少为 `1`，避免刚转入后台的命令被显示为 `0`。
- `config.yaml` 新增 `worktreeRefreshBeforeCreate`，默认开启，创建新 worktree 前先拉取所选上游。
- 模型设置中的 OpenAI Codex OAuth 入口默认开启；设置 `beta.codexOAuth: false` 可隐藏。

### 体验改进

- BYOK 请求对大体积媒体和累积的历史上下文增加字节上限，减少请求体过大导致的问题。
- 长对话的文件列表和历史导航读取更少数据，浏览更快。
- MiniMax API Key 路线改为与登录账号路线共用官方模型列表。

### 问题修复

- 按 Esc 停止对话时，会一并取消该对话持有的后台 Bash 命令和子 Agent，它们的完成通知也不会再重新唤起对话；结果仍保留给下一轮读取。切换会话和 `/clear` 仍保留后台任务继续运行。
- 中断后仅残留后台提醒时，现在可以正常编辑和撤回消息。
- 新一轮运行开始时会清除上一轮失败留下的终端错误，重试成功后不再重复显示旧错误。
- M3 模型的思考开关改为以 thinking 设置发送，不再作为通用推理强度发送。

## 0.5.8 · 2026-09-28

### 新增功能

- 内置兜底模型列表补充 M3.1-Flash-Preview。

### 体验改进

- Plugin Hook 的提示会显示在当前会话和恢复后的历史中，便于了解 Hook 执行结果；这些提示不会加入模型上下文。

### 问题修复

- 通过 `--session` 或 `--continue` 恢复会话时，先清理旧进程遗留的终端滚动历史再回放，避免重复显示历史内容；普通启动保留 Shell 历史。
- 改进慢终端的输出排队与退出处理，减少输出积压，并在退出、挂起或打开外部编辑器前等待终端输出完成。

## 0.5.6 · 2026-09-28

### 新增功能

- 新建自定义 Provider 时，可使用当前填写的 API Key 从 `/models` 导入模型；搜索并选中模型、连接测试成功后再保存。导入失败时可重试或手动填写模型 ID。

### 问题修复

- Token 速度按模型服务返回的实际输出 token 数和生成耗时计算，排除首 token 等待和工具执行时间；不再显示流式文本估算值，等待后续请求或工具时保留已确认的速度。
- 重新加载历史消息时保留生成计时；缺少计时的旧消息不参与速度统计，低于 10 token/s 时保留一位小数。
- Bash 工具的自然语言描述不再被当作 Shell 命令高亮；实际命令继续保留语法高亮。

## 0.5.5 · 2026-09-27

### 新增功能

- 终端标题显示当前状态、会话名称和 MCode，例如 `Needs approval | Fix login | MCode`，并随会话重命名和切换更新。回合完成、失败、权限请求和提问的通知会标明所属会话并去重；完成通知会等待该会话的排队消息执行完毕。可在 `config.yaml` 中通过 `tui.terminalTitle` 和 `tui.notifications` 配置。

### 体验改进

- Bash 命令自动转入后台时，默认及最大总执行时限延长至 1 小时；显式后台任务未指定超时时也默认保留 1 小时。前台等待 60 秒后可返回任务 ID，转入后台不会重新计时。
- 减少安装包启动时加载的依赖，降低启动依赖体积。
- 改进上下文自动压缩的稳定性：大上下文模型会为回复预留输出空间并更早开始压缩；使用 adaptive thinking 的模型在高推理强度下，不再因思考内容占满输出预算而反复压缩失败。
- 更新下载遵循与 TUI 相同的代理设置。
- Memory 工具返回给模型的结果限制在 16 KiB 内，保留首尾预览并提示如何读取更多内容。
- 长会话在索引和回放历史时减少重复工作。

## 0.5.4 · 2026-09-24

### 新增功能

- 在 `/model` 中按 `Ctrl+S` 收藏或取消收藏模型。收藏模型在顶部单独分组、按添加顺序显示，并跨会话保存。

### 问题修复

- 向上浏览聊天记录后，视口扩大或内容、底部栏缩短时仍保持当前滚动状态。

## 0.5.3 · 2026-09-24

### 新增功能

- 输入 `@` 可选择已安装的 Plugin。发送、排队、恢复草稿和编辑历史消息时保留所选插件的来源，同名插件不会互相替代。

### 体验改进

- Bash 工具按实际 Shell 和本轮后台能力提供指引；托管前台命令最多等待 60 秒后返回任务 ID，前台与后台共用同一命令截止时间。
- 大量 Bash 输出保留首尾内容，分别报告进程结果与输出持久化状态，并限制后台任务回执长度。
- `/theme` 使用左右方向键切换浅色、自动和深色外观；自定义主题监听启动时会主动同步，减少保存后未立即生效的情况。
- 工作区 Skill 目录（`.agents/skills`、`.claude/skills`、`.minimax/skills`）支持指向其他位置的符号链接，并监听链接目录内的新增和修改。

### 问题修复

- 模型尚未输出正文或执行工具时，按 `Esc` 中断会将消息恢复到输入框，并保留附件及中断期间新输入的文字。
- 修复收起补全、历史搜索、设置等临时面板或多行输入后，聊天区域未恢复、内容错位的问题；阅读较早消息时，新输出不会打断当前位置，发送消息后重新跟随最新输出。
- 编辑或回退历史后清除已丢弃回合的待办与旧耗时显示；编辑时输入完整 `/rewind` 仍执行本地命令。
- 大文件编辑的差异预览增加大小与计算时间上限，省略时明确提示，不再误显示为没有改动。
- 未绑定 Goal 的普通回合调用 Goal 工具时，返回可恢复错误，不再提前结束用户回合。
- Windows 托管更新通过已安装包的 Node 入口校验版本，支持包含空格与 Shell 特殊字符的安装路径。

## 0.5.2 · 2026-09-22

### 新增功能

- 新增 `/theme` 主题面板，支持实时预览切换。可在 `minimax`、`midnight`、`graphite`、`aurora` 等内置主题中选择，也可以自己在 `tui/themes/*.json` 下编写主题文件。每个主题都提供深色和浅色两套配色，默认跟随终端背景自动切换，也可以锁定明暗。
- 自定义主题文件支持局部覆盖、颜色别名和语法色板，并支持热重载：正在使用的主题改完保存即生效，无需重启。
- 主题选择保存在 `tui/tui-settings.json`，与 `tuiMode` 共用同一份文件，也可以写成 `<主题ID>/light` 或 `<主题ID>/dark` 锁定外观。无法识别的值会回退到默认主题，不会阻断启动。

### 体验改进

- 长对话通过复用已验证的历史并减少运行时加载，响应更流畅。
- 可选的 Provider 预设同步失败时，只要原有配置未被破坏，仍可继续启动。

### 问题修复

- 修复长对话上滚查看历史后，回合结束时画面跳回会话开头的问题。已显示的内容现在保持原位，输入框仍在底部。
- 修复 Apple Terminal 中仅样式变化时残留旧输入框、状态栏或重复正文的问题。可见区域重绘现在原地擦除，不再把旧行滚入终端的原生滚动历史。
- 修复 Bash 通过 Windows PowerShell 包装执行时，失败命令被显示为成功的问题；现在会保留原生命令退出码。
- WSL 中自动转换附件路径，可直接附加 Windows 盘符、UNC 路径和 `file://` URL。
- 修复 Windows 下重写私有配置文件导致启动失败的问题。
- 会话历史写入遇到存储繁忙时会自动重试；等待写入期间停止回合，仍会正确保留已停止状态。

## 0.5.1 · 2026-09-21

### 体验改进

- 进一步减少长对话中重复的历史处理和 Token 估算。
- Provider 配置显示 Base URL，支持通过 `ctrl+e` 在连接测试前修改；测试失败时明确提示配置尚未保存。Z.AI 与智谱预设分别标注 Coding Plan 和 API 两类端点。

### 问题修复

- 修复工具执行期间 `/btw` 侧会话创建失败的问题。
- 修复部分终端粘贴多行文本时逐行意外提交的问题。
- 修复重绘时输入法候选框偏离输入框（包括 Windows 终端），以及历史内容变化后残留旧行的问题。
- 使用自定义 Provider 或 API Key 的本地会话处理标题时，不再依赖托管账号登录；所选自定义 Provider 不需要 MiniMax 账号时，欢迎页也不再提示登录。
- Z.AI 与智谱 Coding Plan 端点的 Token 估算不再因计数请求失败而退回本地近似值。
- Memory 编辑内容中的 `$&`、`$$` 等序列会按原文写入。

## 0.5.0 · 2026-09-20

### 新增功能

- 交互模式支持 `mcode -m <provider/model>`，为当前会话指定模型。
- Provider 配置支持显式声明上下文和输出上限、图片输入能力（`--support-image`），并通过 `--use` 在保存前测试模型。
- ACP 客户端可在原生命令之外，发现当前会话 Agent 和工作区中已启用的 Skill。
- 全屏对话记录支持点击和拖动滚动条；状态栏可选 `context-meter`，显示剩余上下文刻度。
- 每个 GitHub Release 都附带带版本号的 npm 安装包 `minimax-code-X.Y.Z.tar.gz` 及 `.sha256` 校验文件。

### 体验改进

- 减少长对话中重复的历史处理和 Token 估算。
- Provider 预设会导入其明确声明的推理强度选项。
- 源码构建的默认数据目录改为 `~/.minimax`，与已发布的 npm CLI 一致。原先默认的 `~/.minimax-code` 中的数据不会被迁移；如需继续使用，请设置 `MINIMAX_DATA_DIR`。
- 自动上传指标和诊断信息默认关闭，需要单独同意；同时遵循全局退出设置。

### 问题修复

- 改善重绘时的终端滚动历史保留，并确保内容收起后思考摘要和输入框仍然可见。
- 设置更新遇到格式错误的配置文件时会拒绝写入，保留原文件内容。
- 回复中的无效附件标记会被清理，即使没有有效附件也不会残留；基于路径的附件不再显示重复占位符。
- 对 Mistral、SiliconFlow、DashScope 和 Kimi Coding 开启思考的自定义连接，系统提示词改用这些端点支持的角色发送。
- 内置 Skill 和当前 Agent 的 Skill 资源文件在所有权限模式下均可读取。
- 内容审核失败会如实报告，不再误报为网络连接问题。
- 上下文压缩后重新计算上下文用量，不再显示压缩前的数值。
- Bash 的拒绝和询问规则同样匹配带 `nohup`、`timeout` 等透明包装前缀的命令。
- 模型输出中的终端控制序列会在显示前清理；读取 MCode 私有运行数据需要授权。
- 可能包含凭据的配置文件仅限所有者访问。
- `replace_all` 编辑保留字面 `$` 序列。
- 会话 diff 按目标路径报告重命名文件，并保留 Unicode 路径。
- `NO_PROXY` 为空时回退读取 `no_proxy`；npm 由 pnpm Shell shim 提供时也能正常更新。

## 0.4.12 · 2026-09-18

### 体验改进

- 默认状态栏在尚无用量时显示上下文容量，获得用量后自动切换为剩余百分比，避免重复展示上下文信息。

### 问题修复

- 修复会话状态刷新触发重绘时清空终端滚动历史，或导致 Windows Terminal 跳到历史开头的问题。

## 0.4.11 · 2026-09-17

### 问题修复

- 修复 macOS 和 Linux 终端粘贴带转义空格的图片路径时添加失败的问题，兼容长文件名及同时包含反斜杠和空格的文件名。
- 修复登录或退出登录后，顶部登录状态未及时刷新的问题。

## 0.4.10 · 2026-09-17

### 体验改进

- 默认状态栏显示当前上下文总容量，例如 `Context 1M` 或 `Context 512K`；已自定义状态栏的用户可在 `/statusline` 中启用 `context-window`。

### 问题修复

- 新会话及默认模型更新会正确继承所选上下文容量。
- 压缩上下文期间提交的消息会进入等待队列，避免发送失败。
- 已完成的 Shell 命令结果不再在后续对话中重复显示。

## 0.4.9 · 2026-09-16

### 新增

- `mcode exec` 和 `mcode exec review` 支持通过 `--effort` 指定本次运行的思考强度；不支持的档位会在执行前报错，且不会改写会话已保存的强度。

### 修复

- 修复默认思考强度的保存与恢复，使新会话和实际请求使用的强度与模型选择器、状态栏显示一致。
- 模型选择尊重已配置的默认强度和固定档位，并保留关闭思考的设置。

## 0.4.8 · 2026-09-16

### 新增

- Explore 子代理支持使用前台 Bash 检查代码与 Git 状态；沙箱可用时使用只读文件系统策略。

### 改进

- 改善内容审核后的响应处理，支持按审核引导重新生成或返回适用的固定回复，并撤回被拦截的草稿。
- 改善超长思考内容预览时的响应速度，展开详情仍可查看完整内容。
- 运行状态、单轮结束摘要和 Goal 统一使用 `s`、`min`、`h` 显示耗时，超过一小时仍保留秒数。

### 修复

- 恢复支持思考的自定义 Provider 模型的思考开关，保留已有的实际默认行为。
- 修复自定义 Agent 与内置 Agent 同名时的启动失败，并在迁移时保留自定义配置。
- 改善 兼容接口的流式响应取消，避免中断后仍等待数据读取。
- 双击 Esc 或使用 `/edit` 编辑上一条消息时，恢复可操作的图片标签，支持删除、撤销和重新发送；有可读本地文件时可再次预览。
- 修复运行中追加图片或文件时的附件校验失败，并避免已接收的附件随草稿临时文件清理而丢失。

## 0.4.7 · 2026-09-15

### 新增

- 非交互执行支持通过 `mcode exec --prompt-mode tui|coding|work`
  选择终端、编程或通用工作指令，默认仍为终端模式。

### 改进

- 新添加的自定义 Provider 模型在支持时默认开启可切换的思考模式；保留已有模型设置和显式选择。
- 改善提供 OpenAI 风格模型列表的网关兼容性；连接测试使用模型配置的输出上限。

### 修复

- 改善 MCP 服务名与工具名兼容性、会话间连接隔离，并避免连接测试超时后继续发现工具。
- 修复子任务中后台 Shell 结果未回传的问题，并在子任务结束时清理剩余后台工作。
- 避免自定义 Provider 已开始输出可见内容后重试，导致响应被重复播放。
- 执行异常结束时保留运行中发送的消息，保持会话历史一致。

## 0.4.6 · 2026-09-14

### 改进

- 粘贴图片后可在输入框上方预览，并查看格式、尺寸、文件大小和文件名；光标移回图片标签时可再次查看。不支持显示图片的终端仍会显示图片信息。
- 按 Esc 收起图片预览，Enter 保持发送行为；预览失败不影响原图发送。

### 修复

- 修复 iTerm2 等终端在每条消息旁显示多余箭头、命令高亮条，以及重绘时可能干扰光标位置的问题。

## 0.4.5 · 2026-09-14

### 改进

- 联网搜索改用内置工具，无需等待额外的搜索 MCP 服务启动；用户自行配置的 MCP 服务继续正常使用。
- 移除安装包中不再需要的搜索服务组件。

## 0.4.3 · 2026-09-13

### 改进

- 支持在 `config.yaml` 为自定义 Provider 的模型声明
  `compat`，指定上游支持的消息角色、Token 参数和思考格式，改善网关转发场景的协议兼容性；需要显式配置后生效。

### 修复

- 修复会话重命名面板重复显示原标题、长标题被截断的问题；输入框保留完整标题，可移动光标滚动编辑。

## 0.4.2 · 2026-09-11

### 新增

- 自动加载会话主工作目录 `.mcp.json` 中的项目 MCP 服务，可在 `/mcp` 查看配置来源与连接状态。
- 在 `/model` 中通过 Tab / Shift+Tab 切换模型支持的上下文档位，包括 M3 的 512K /
  1M，并应用到当前会话、保存为默认值。
- 已提供 OpenAI
  Codex 登录入口的版本支持选择浏览器登录或设备码登录，可取消授权，并在验证码过期后重试。

### 改进

- 在 `/provider` 按 `r` 刷新第三方连接的模型列表，按 `e` 编辑 API Key、Base URL、模型或别名。
- 添加模型时可复用已有 Provider 连接，无需重新输入 API Key；需要多个账号时可明确添加另一连接。

### 修复

- 修复 OpenAI Responses 多个工具调用交错流式返回时，工具参数错配的问题。
- 尚未创建侧会话时，切换快捷键会明确提示先运行 `/btw`，避免误以为快捷键会创建侧会话。

## 0.4.1 · 2026-09-11

### 改进

- 在已有会话中切换模型时，提示可能无法复用提示词缓存并产生额外费用。
- Goal 展示具体等待原因，包括正在验证结果的状态。
- Goal 连续三轮未调用工具时自动暂停，避免持续空转。

### 修复

- 恢复终端专用系统提示词，能力指令随功能开关生效。
- 修复 Goal 被用户消息打断后停止续跑、延迟用量结算干扰执行，以及等待依赖时阻塞排队消息的问题。
- 快捷键提示跟随自定义绑定，正确展示别名和已禁用的按键。
- 后台任务详情显示完整命令和错误信息，长文本及多行内容自动换行。

## 0.4.0 · 2026-09-11

### 新增

- 支持通过 `/review` 或 `mcode exec review` 审查本地代码变更，审查结果附带文件位置。
- 支持以 `!` 执行 Shell 命令、以 `!!` 将结果保留在本地，并通过 Tab 补全命令和路径。
- 支持通过 `/statusline` 交互配置状态栏并即时生效，也可展示自定义命令输出。

### 改进

- 斜杠命令支持参数提示和连续补全；命令面板统一标题、边框与底部操作栏。
- 无界面任务支持结构化输出校验，并提供更清晰的进度和失败诊断。

### 修复

- 改善上下文压缩遇到超大输入时的恢复，并修复分叉会话时的历史一致性问题。
- 诊断报告在部分文件收集失败时保留其余可用内容。

## 0.3.11 · 2026-09-09

### 问题修复

- 修复长任务中登录凭据多次续期后，模型请求仍使用旧凭据而以 401 中断的问题。

## 0.3.10 · 2026-09-08

### 体验改进

- TUI 菜单和选择器中的选中项统一使用蓝色高亮。
- 命令菜单中的命令说明统一使用英文。

## 0.3.9 · 2026-09-07

### 问题修复

- `/btw` 和 `/side` 侧会话沿用主会话的当前权限模式，不再追加独立确认；Full
  access 下无需额外确认，其他模式仍按正常权限规则处理。
- 草稿恢复清理会跳过不存在的文件，避免反复无效删除耗尽安全预算、干扰后续操作。

## 0.3.8 · 2026-09-07

### 体验改进

- `/status`
  补齐运行版本、账号与套餐、指令文件来源、Default/Plan 切换状态，以及 5 小时和每周额度的剩余比例与重置倒计时。
- 状态面板采用紧凑布局，长路径自动换行；账号信息加载中或查询失败时，仍可查看本地配置。
- `/logout` 和 `mcode logout`
  会打印完整的浏览器登出链接，并打开当前地区和环境对应的登出页。开发机或无图形界面环境可复制链接手动打开，命令完成无需等待浏览器或页面结果。

### 问题修复

- 修复已登录账号自动上报错误报告时的鉴权问题。

## 0.3.7 · 2026-09-07

### 改进

- 长会话搜索和渲染更流畅：缓存搜索索引和稳定的 Markdown 内容，减少调整终端尺寸时的历史重绘，并更清晰地展示工具重试摘要。
- 默认状态栏在剩余上下文不超过 25% 时提示；显式配置 `context-remaining`
  可持续显示有效用量，窄屏优先保留关键状态。
- 终端通知支持按焦点状态和发送方式配置，改善 cmux 兼容性；输入框快捷键提示适配当前平台。

### 修复

- 改善切换账号、取消登录和离线启动时的共享登录恢复，处理并发凭据续期与延迟登出同步。
- 安装和修复指引保留选定的包名、版本和 registry，并说明 npm
  12 阻止安装脚本时如何恢复原生 SQLite 依赖。

## 0.3.6 · 2026-09-07

### 问题修复

- 与 MiniMax 桌面端共用数据目录时，官方模型地址改为在 TUI 内按当前环境解析：读取配置和首次初始化不再向共享配置文件写入新的官方地址，避免影响旧版桌面端；自定义（BYOK）服务地址行为不变。
- 遗留模型自动恢复扩展到编号模型别名和已下线的默认模型，并统一覆盖模型列表、Goal模型校验和登录检查：指向旧官方网关的模型选择依次解析为官方同名模型、配置默认模型和当前官方默认模型；共享默认模型、会话模型引用和迁移记录保持不变，仅用户主动选择模型才会写回配置。
- 修复 npm 12 下安装或更新导致 SQLite 原生模块损坏的问题：安装和更新会授权 MCode 与 `better-sqlite3`
  的安装脚本并保留可选原生依赖；原生模块加载失败时，启动会按安装来源给出对应的修复命令，启动早期错误也会如实报告而不是静默失败。

## 0.3.5 · 2026-09-07

### 问题修复

- 旧版自定义渠道模型的自动修复从启动时扩展到恢复会话和排队消息:遗留模型选择会切换为官方渠道同名模型,同名模型不可用时使用官方默认模型,并保存到对应会话或默认配置;模型列表不再显示遗留渠道入口。
- 响应失败或被停止后,尚未执行的排队消息会保留并显示暂停状态。运行 `/queue` 后按 `c`
  可从队首继续,也可以编辑、恢复或删除待发送消息;暂停期间发送新消息时,可选择先发送新消息再继续原队列,或先清空待发送消息,取消则保留草稿。重新打开会话会显示暂停队列,等待主动继续。
- TUI 内更新改用 MCode 自带的 Node 运行 npm,并在激活前用同一运行时校验新版本的原生模块,修复系统 Node 版本不同导致更新后无法启动的问题;校验失败时保持旧版本可用。
- macOS/Linux 安装器将所选 Node 解析为真实路径,统一用于安装、启动器和安装回执,重跑时按该运行时检查原生模块;同版本安装损坏时自动进入修复安装,无需手动清理安装目录。

## 0.3.4 · 2026-09-06

### 体验改进

- 启动时检测到当前选中的是旧版自定义渠道中的模型时，自动切换到官方渠道的同名模型。

### 问题修复

- `/login` 和 `/logout` 命令始终可用：`/login`
  在已登录时也会向服务端换取新凭据，瞬时刷新失败则保持已登录状态；`/logout` 在已登出时安全跳过。
- 登录凭据被服务端永久拒绝时，自动清除失效凭据并回退到设备授权流程重新登录，修复 `/login`
  反复报错的死循环；临时错误或配置错误不再误清除有效凭据。
- 服务或资源故障时如实报告失败原因，仅在确实需要登录时才提示重新登录。
- 国内账号登录切换到新的认证服务地址。
- 输入草稿恢复失败不再影响正常输入和其他操作。
- 会话历史清单出现重复时自动恢复，避免会话历史加载失败。

## 0.3.3 · 2026-09-05

### 体验改进

- 侧会话页脚明确提示切换快捷键将打开哪个视图；macOS Terminal.app 中显示实际支持的 `Ctrl+-` 快捷键。

### 问题修复

- 登录、退出及重复退出时，立即同步当前运行会话的凭据，不再等待后台凭据通知。
- 内容审核遇到凭据过期时，尝试恢复凭据并使用新凭据重试一次；恢复失败仍阻止请求并提示重新登录。

## 0.3.2 · 2026-09-04

### 新增功能

- 新增 `/btw [问题]` 和 `/side [问题]`，可在主任务继续运行时开启临时侧会话提问。按 `Ctrl+/`
  切换视图，使用 `/parent` 返回主视图，或在侧会话的空 Composer 中按 `Ctrl+C` 丢弃侧会话。
- 侧会话继承主会话已提交的上下文，并显示主任务当前状态；具备修改能力的工具在任何权限模式下都需明确确认后执行。
- 内网包支持全局参数 `--env test|staging|prod` 覆盖本次启动环境，`pre` 是 `staging`
  的别名。登录和更新重启后保留本次选择，不修改已保存配置或包的更新通道；公网包不提供该参数。

### 体验改进

- Markdown 标题、行内代码和链接的视觉区分更加清晰，16 色终端中的代码语法高亮更易阅读。

### 问题修复

- 修复侧会话中输入法候选窗的位置偏移。
- 排队提示现在跟随自定义快捷键同步更新，支持多组绑定和未绑定状态。
- Markdown 链接正确保留嵌套格式，并在链接结束后恢复周围正文样式。
- PR 和 MR 链接按 Session 实际工作目录记录，避免关联到其他 checkout。

## 0.3.1 · 2026-09-04

### 新增功能

- TUI 与 Desktop 统一使用 Shared OAuth Core 管理同一账号登录态；Runtime 与内嵌 `mcode-tools`
  只消费短期 Access Token lease，不读取 Refresh Token。
- 受管 `mcode-tools` launcher 启用前会校验 version lock、package identity、lease protocol 和 CLI
  SHA-256；任一校验失败都保持 fail-closed。
- 新增统一 `/tasks` 任务中心，集中展示 Agent
  Team 和 Runtime 后台任务；Composer 上方使用按严重程度排序的紧凑摘要，并可进一步查看子 Session
  Transcript。
- 新增可选的 `[V]` 机读状态栏和终端结果记录，便于自动化集成；普通状态栏也可展示当前分支对应的 GitHub
  PR 或 GitLab MR。
- 内置 Subagent 可在 Runtime 启动和恢复后保留显式启用的 Web Search 能力。

### 体验改进

- 内部 test / staging 构建支持显式全局参数 `--lane <name>`
  进行 OAuth 联调；prod 构建拒绝该参数，MCode 也不会从环境变量隐式读取 lane。
- Composer 会在提交前区分 Prompt、Command 和 Skill 输入，展示本地化空状态提示，并将无参数 slash 命令后跟随正文的整句按普通提示词发送。
- Provider 配置支持更完整的 models.dev 搜索、更清晰的模型浏览和更安全的 API Key 编辑。
- Queue 和 Steer 在暂停、取消、恢复和后续消息交付期间会持续与当前 Turn 对齐。
- 模型重试、Goal 完成和上下文压缩会展示更清晰的进度与实际 Provider token 用量；Plan
  Review 正文保持在 Transcript 中可滚动查看。
- 安装 MCode 后无需启动 TUI 即可使用受管 `mcode-tools` 命令，更新时会保持包自有 launcher 干净。

### 问题修复

- 非法 grep 正则现在会返回结构化、可操作的 Search 失败信息，并给出按字面匹配的建议，不再直接暴露 ripgrep 原始解析错误。
- 编辑 Custom
  Provider 后会作废旧的连接测试状态，URL、凭证、header 或 API 格式变更后不再展示过期结果。
- 修复 Plugin Manager 搜索结果中 Space 无法切换选中状态的问题，同时保留通过 `Shift+Space`
  输入字面搜索空格的能力。
- 修复暂停后的 Queue 拒绝后续输入、Steer 清理失败覆盖已启动 Turn，以及待生效 Steer 消息展示时机错乱的问题。
- 修复 Session 创建后 `/compact`
  联想偶发消失、模型重试进度不可见，以及 Goal 完成或安审错误指引不完整的问题。
- 修复新安装将包内私有 Node runtime 暴露到 `PATH` 的问题，并收紧 Windows
  shell 重定向场景下的删除命令检查。

## 0.2.7 · 2026-08-28

### 体验改进

- 由安装器管理的更新会先发布完整的版本化目录，再原子切换新 Session 使用的版本；正在运行的 Session 可以继续使用旧版本，不再阻塞激活。更新过程也会展示各阶段，并在包管理器仍在运行时持续输出心跳。
- 回复运行期间改用 `Alt+Enter` 将后续任务放入 Queue，`Tab` 只负责 Composer 补全；`Enter`
  继续用于 steer 当前 Turn。
- Welcome 版本亮点与 `/changelog`
  会按系统语言选择安装包内的英文或简体中文更新日志，中文文件缺失时稳定回退英文。
- TUI Session 改用独立的终端 Prompt Profile，不再加载 Desktop `user.md`
  内容，避免 Desktop 专属个人指令影响终端行为。

### 问题修复

- 修复 Regular 与 Fullscreen 在临时行收起、历史重新测量或交互区域变化时可能清空原生 scrollback、产生大段空白、重复历史行或重复 footer 帧的问题，并保持原有滚动位置。
- 修复 Goal 与后台任务活跃时 Permission、Questionnaire 等阻塞交互可能被挤出可见区域的问题；长历史全部展开时只格式化 viewport 与 overscan 范围。
- 修复用户输入的整行高亮、首条消息紧凑间距和终端语义标记不一致，导致首行偏移或样式丢失的问题。

## 0.2.6 · 2026-08-27

### 体验改进

- Bash 审批框和 Transcript 会统一提取并高亮真实命令，不再把 JSON 外壳与转义字符当作 Shell 脚本展示。
- Welcome 页的 `/checkin` 提示改为纳入启动 Tips 轮播，不再错放到版本变化区域。
- 后台任务会在 Composer 上方显示摘要和最多三条任务行，其余任务收为 `… N more`。

### 问题修复

- 修复剩余使用额度显示小数的问题，按实际积分单位统一显示为整数。
- 修复启动首帧保留旧 Shell 提示符的问题，进入 MCode 时会先刷新当前终端画面。

## 0.2.5 · 2026-08-27

### 新增功能

- `/sessions` 升级为 Session
  Center，可以在当前 workspace 或全部范围中搜索、切换、重命名、归档和恢复 Session，并支持
  `id:`、`path:`、`type:`、`status:`、`model:` 等筛选。
- 新增
  `/history`，可以浏览当前 Session 的输入历史，预览后创建分支、编辑历史输入、仅回退会话，或同时回退会话与文件；回复运行期间保持只读浏览。
- Welcome 会从当前版本更新记录中随机展示三条变化；新增
  `/changelog`，可通过只读面板查看安装包内的完整历史记录。
- Composer 上方新增任务面板，在不改写 Transcript 历史的前提下展示 Agent
  Team 和 Runtime 后台任务的实时状态。
- 新增 `/checkin`，可以在 TUI 中完成每日签到并查看连续签到、累计天数和奖励结果。
- `/model` 支持展示和选择第三方 Provider 提供的模型，并在需要时引导完成 Provider 配置。

### 体验改进

- `/context`、`/usage` 与 `/status`
  改为可关闭的当前交互面板，查看结束后不会在 Transcript 或 Session 历史中留下记录。
- 状态栏与用量面板可以展示当前 Session 的 Cache Read 比例，并在统计信息不足时避免显示误导性的比率。
- Queue 与 Steer 的状态、目标和恢复反馈更清晰；运行中可以选择已排队消息作为 Steer 目标，切换 Session、取消或恢复运行时会保持当前队列归属一致。
- 回复运行期间会隐藏并拒绝创建、切换、重命名、归档、分支、回退、编辑历史和压缩 Session 的命令；只读历史、Queue、Steer 与 Stop 等安全操作保持可用。
- 审批框与 Tool 执行摘要会按 Shell 语义统一高亮命令，长命令更容易阅读。
- Coding 与 Work 模式会保持 Markdown 链接的标签和目标为可点击格式，避免链接被错误渲染为行内代码。
- Regular 模式的流式更新、主题变化和 Surface 切换减少了完整重绘；长 Session 的 Inspector 只格式化当前 viewport 附近内容，降低持续输出和滚动时的额外开销。
- 正式包按启动路径拆分并延迟加载非必要资源，缩短版本查询、首帧显示和可提交消息前的等待时间。
- 长 Session 会对累计 ToolResult 统一压缩，并保留可恢复的原始输出，减少上下文占用和重复裁剪。
- TUI 会在本地有界保存经过脱敏的异常退出与生命周期故障信息，并在登录后自动上报；采集或上报失败不会阻塞启动、退出或正常交互。

### 问题修复

- 修复 Regular 模式在实时更新时重放完整 Transcript、破坏终端原生 scrollback 或造成历史内容跳动的问题。
- 修复退出、更新、外部编辑器返回和终端恢复过程中重复刷新或过早结束清理的问题。
- 修复终端或自动补全子进程发生 EOF 时错误终止 TUI，或无法保留首个停止原因的问题。
- 修复 Session 历史操作、Queue 消息与后台任务在异步返回、恢复或 Session 切换时可能投影到错误上下文的问题。
- 修复未显式指定模型的内置 Agent 未继承当前会话模型，以及 Goal
  verifier 等子任务的显式模型路由被 Agent 配置覆盖的问题。
- 修复旧版本遗留的 `main` / `mavis` Agent 数据可能导致 Runtime 启动失败的问题。
- 修复 `/fork` 在当前仓库无法安全创建隔离 worktree 时仍展示该选项、选择后才失败的问题。
- 修复 MiniMax Plugin Hook 收到错误的 Tool 名称或输入结构，导致 Hook 匹配和输入改写失效的问题。
- 修复内置 Matrix 工具访问受管服务时使用错误鉴权方式的问题。
- 修复安装或更新重复执行、下载中断或激活失败时可能留下不完整版本的问题，并支持从事务记录恢复。

## 0.2.4 · 2026-08-24

### 新增功能

- `mcode acp` 扩展 Session 控制面，支持 Session
  fork、模式与配置切换、队列/Steer、Goal 和 delegation，并在连接重绑、取消和权限/问卷交互中保持状态归属一致。
- 安装后的 Plugin Skills 可以直接通过 `/` 搜索和调用。
- 支持兼容 Plugin 格式的生命周期 Hooks，并补齐 Runtime 侧的兼容性处理。
- Goal 支持运行时预算、自动结算和独立验证；Ask 等待自动继续时会展示倒计时。
- `mcode exec` 补齐自动化场景的结构化事件与输出。
- 可以按 Ctrl+U 接续最近一个 Codex Session。

### 体验改进

- 启动阶段会展示 Server
  loading 状态，Runtime 就绪前不会提交消息；启动动画和功能页面会跟随当前 TUI 模式正确布局。
- Composer 空闲时会展示操作 Tips。
- 图片绝对路径粘贴后改为简短占位符，Agent
  Team 子任务行在状态更新时保持稳定，长时间 Bash 和后台任务的进度提示更清晰。
- 长会话上下文压缩会优先采用至少节省 70% 上下文的工具结果裁剪，减少低收益裁剪；后台任务提醒的去重与读取计数更稳定。

### 问题修复

- 限制 Tool Transcript 对单个 Tool
  input/detail 的保留上限，超限时保留首尾内容并显示原始字节数，避免大 payload 长时间占用内存。
- 修复旧 BYOK Provider、Session 和历史 Custom
  Agent 配置在 TUI 启动阶段干扰迁移或阻塞 Runtime 的问题。
- Permission
  Core 收口为确定性的权限策略 owner；命令级拒绝保持 fail-closed，Windows 可安全回收的字面删除命令按固定目标执行，复杂或无法证明的命令继续拒绝。
- 修复 npm-prefix 中 pending 更新无法继续的问题。
- 修复本地时区变化导致 Session canonical
  history 路径变化，以及 Host 失败、Fork 时的历史保留边界问题。
- 修复模型上下文变化后压缩失败、Compact checkpoint 丢失 Subagent 状态的问题。

## 0.2.3 · 2026-08-22

### 新增功能

- 新增
  `/export [path.md]`，可将当前 Session 的完整历史导出为 Markdown；支持 workspace 相对路径、冲突文件自动加后缀、凭据脱敏、0600 文件权限和可点击的本地文件链接。
- 模型选择器按 Provider 分组，支持实时搜索 Provider、模型名、显示名、variant 和
  `provider/model`，并支持退格、删除、左右移动光标及保留完整模型目录。

### 体验改进

- `/rename` 支持无参数打开 Session Manager 并预选当前 Session；Permission、Plan
  Review、Questionnaire 等交互统一了嵌套输入 focus、取消、失败反馈和恢复路径。
- Ctrl+C 退出确认改为“再次按键即退出”的 armed 状态，清空 Draft 后可用 Ctrl+Z 恢复，不再受固定 500ms 窗口限制。
- 优化了启动性能，非启动项依赖滞后启动

- MiniMax
  Code 产品知识 Skill 改为首层路由，携带可信 region 上下文并按 account、Agent、extension、workflow 等主题加载对应参考资料。

### 问题修复

- 修复 Turn 内发生压缩后历史收口仍引用过期身份的问题，避免长会话继续执行时状态对账错误。
- 修复 `tool_trim` 持久化改写用户消息导致 Turn 失败的问题，保留原始用户 payload。
- 修复 `mcode update` 在 npm 返回单元素版本数组时的解析问题。
- 修复运行结果、Agent Team 和 Runtime 事件在重连、重复或乱序到达时的结算一致性问题。

## 0.2.2 · 2026-08-21

### 新增功能

- 新增 `/rewind` 与
  `/edit`，可以从历史消息选择回退范围、预览变更并编辑后重新提交；`/fork`、附件和 Draft 恢复统一复用 Runtime 会话契约。

### 体验改进

- `/update` 在有多个 MCode
  session 运行时会显示实际阻塞数量，并持续等待旧进程安全退出后再激活，避免更新因固定超时停在中间状态。
- Slash
  Review 在上下文预算不足时自动切换到紧凑的 Git 自发现 Prompt，保留 Review 结果和恢复路径，长会话更不容易因输入过大失败。

### 问题修复

- 修复 Agent Team 从历史 Session 恢复后将已完成子任务继续累计耗时的问题。
- 修复终端以 EOF 结束时被误报为异常，以及多个 cleanup 步骤共享超时导致后续资源未关闭的问题。
- 修复旧版 turn lease 在进程重启后可能长期占用 Session、阻塞后续操作的问题。

## 0.2.1 · 2026-08-20

### 体验改进

- `/settings`
  会同时展示 Regular 与 Fullscreen 的实际布局差异；方向键只移动焦点，确认后才应用所选模式。

### 问题修复

- 修复 Fullscreen 输入框总是滞后一帧，必须再按一次键才显示上一个字符的问题。

## 0.2.0 · 2026-08-20

### 新增功能

- 重建终端渲染与输入基建，统一 regular/fullscreen、Markdown、Unicode、图片、键盘、鼠标、搜索和窗口 resize 行为。
- Permission 请求改为完整的审批卡片，清晰展示命令、文件、匹配规则和风险，并区分单次允许、会话允许与拒绝；审批会保持打开，直到 Runtime 确认结果。
- SSH 会话中的 `/copy` 支持通过终端协议写入本地剪贴板；任务完成通知也会按终端能力去重发送。
- 新增 `sessionTitle.enabled` 配置，可以关闭 Runtime 的 Session 标题模型请求。

### 体验改进

- 重新设计 `/context`、`/usage` 与
  `/status`，用容量、比例和状态层级展示上下文构成、Token 用量、模型、推理强度、Compaction 与运行状态。
- Runtime 会根据剩余上下文动态调整输出预算和 Compact 水位，长会话不再因为模型的完整输出上限过早压缩，同时保留安全的单轮输出空间。
- 长任务存在未完成 Todo 时，Agent 会按 assistant
  iteration 节奏重新检查任务进度，减少长时间执行后遗漏剩余步骤。
- Project 级 Skill 会正确进入 TUI Slash Command 补全；MCP
  Server 冷启动期间保持启动中状态，不再因首次查询超时误报失败。
- fullscreen 中滚动、搜索、选择和 tail
  follow 由同一 viewport 管理；regular 与 fullscreen 切换不会重建 Runtime，也不会丢失 Session、Draft、附件或阻塞交互。

### 问题修复

- 修复 fullscreen 中 Slash
  Command 补全或功能列表展开时输入框被裁掉、退出后需要额外按键才恢复的问题。
- 修复 fullscreen AskUser 覆盖最近消息，以及 namespaced AskUser
  Tool 完成态泄漏到 Transcript 的问题。
- 修复流式返回时切换 Tool details 导致 viewport 闪回顶部；Windows 图片粘贴改为优先提示
  `Alt+V`，并以`Ctrl+Z` 提供不与 Windows Terminal 缩放冲突的 Editor/Draft undo。
- 修复 PowerShell 中通过 `Ctrl+G` 编辑 Draft 后，外部编辑器退出但 Composer 无法继续输入的问题。
- 修复 regular 模式下 Runtime 状态刷新会打断 Slash Command 候选，导致第一次 `/`
  不显示、后续输入与候选慢一拍的问题。
- 修复 regular 模式下长 AskUser、Queue 和 Plan
  viewer 被直接裁掉，导致问题、当前选项或文档内容不可见的问题。
- 将 Settings、AskUser 等交互对 Composer 的替换逻辑统一为 Pi 的挂载状态语义，避免切换空帧中输入框闪现但无法输入，或交互结束后旧内容残留。
- 修复后台 Subagent 完成后复用上一条 Query 的折叠状态和计时，以及 `/review`
  排队消息来源与气泡无法正确对账的问题。
- 修复开启加速索引时，已经失效的 Workspace 阻断当前 Session 继续发送的问题。
- 修复 Windows 本地文件工具的 Read-Before-Write 路径身份不一致，以及 PowerShell 将 `mcode.ps1`
  解析为启动器时被安装器误判失败的问题。
- 修复 `/update` 在 npm prefix 内原地覆盖导致 native
  module 锁冲突的问题，更新改为隔离 staging 后原子切换。

## 0.1.6 · 2026-08-19

### 问题修复

- 修复 Node.js
  26 环境下图片生成、图片搜索与下载、反向搜图、视频和音频等 Matrix 长耗时工具调用失败并提示
  `fetch failed` 的问题。

## 0.1.5 · 2026-08-19

### 新增功能

- 新增
  `/retry`，可在 Provider 或网络故障后重新发送保留的消息；恢复历史 Session 时也能继续未完成的请求，Goal 被阻塞后可以直接恢复。
- 状态栏支持按配置选择和排列目录、Session、Git、模型、推理强度、上下文等信息，并可显示当前运行状态。

### 体验改进

- Provider、网络、鉴权和限流错误会给出更清晰的原因与下一步操作；自动重试期间会展示重试进度，失败上下文不会因切换或恢复 Session 丢失。
- MCP Server 冷启动期间保持启动中状态，不再因首次状态查询超时而误报失败。
- 模型与推理强度会在首轮请求前正确生效；BYOK 连通性测试和 Codex OAuth 代理行为更准确。
- 安装器优先安全复用兼容的系统 Node.js，保留已有 PATH，并支持显式选择经过校验的中国大陆下载镜像。

### 问题修复

- 修复 PowerShell 和 Windows Terminal 中拖选消息并复制时输入框 Draft 被清空的问题。
- 修复 `/quit` 被恢复为输入框 Draft，以及恢复 Session 时误触发 Queue 发送的问题。
- 修复图片粘贴后消息重复显示、Goal 内联附件无法启动和历史分页后执行耗时丢失的问题。
- 修复 Windows launcher 路径转义与部分安装、更新场景的兼容性问题。

## 0.1.4 · 2026-08-18

### 新增功能

- 新增 `/goal`，可以在 TUI 中创建、查看和管理当前 Session
  Goal，并查看目标状态、进度和耗时；Goal 语义与 Desktop 和 Runtime 保持一致。
- 新增 Plugin 管理：`mcode plugin` 和交互式 Plugin
  manager 支持浏览官方与本地来源、安装、启用、停用和移除 Plugin。
- 完善 `/provider` 与 `/model`：可以查看和测试 Provider，在 MiniMax OAuth 与 API
  Key 之间切换，并选择模型和推理强度；当前模型与推理档位会同步显示在状态栏和 `/status` 中。
- 完善 ACP 与持续协作：支持持久化 Session 的列举、加载、恢复和关闭；运行中可以 Queue 后续消息并 steer 当前 Draft 或下一条排队消息，`/new`
  不再破坏 Session 的对应关系。

### 体验改进

- 鼠标滚动、`PgUp` /
  `PgDn`、拖拽选区和复制体验统一优化；选区会随内容滚动保持定位，并支持拖拽选区自动滚动，非 TTY 和兼容终端继续使用终端原生 scrollback。
- 新增 `/context` 与 `/usage` 的可视化信息，展示上下文窗口、Token 构成、会话用量和 Compaction 状态。
- 工具调用、Skill 补全和 Queue 消息展示更及时；生成文件回执改为清晰的可点击路径，点击即可打开对应文件或目录。
- Permission、Questionnaire 和 Compaction 请求统一按 Runtime 合同处理，减少等待中的请求状态丢失或重复展示。

### 问题修复

- 修复拖拽选区滚动时的复制错位，以及 Queue 消息延迟上屏的问题。
- 修复启用 `mcode-tools` 开关后内置 Matrix 工具被错误裁剪的问题。
- 修复 Windows 与 WSL 图片粘贴，以及 TUI 生成文件路径展示中的兼容性问题。

## 0.1.3 · 2026-08-17

### 新增功能

- 通过 ACP 接入编辑器时，可以在重启后重新打开或继续之前的 Session，并修复 `/new`
  可能导致的 Session 错乱。
- `mcode exec` 的 JSON 输出会携带实际使用的模型信息，方便统计用量。
- 新增 `/copy`
  命令，将最近一条 Assistant 回复复制到系统剪贴板并保留 Markdown 格式；没有可复制回复或剪贴板不可用时，会给出明确提示和手动复制路径。

### 体验改进

- Session 标题更准确，工具调用和 Skill 补全也更清晰。
- macOS 滚动快捷键改为更符合实际键盘的 `Fn` 组合键提示。

### 问题修复

- 使用 MiniMax API Key 时，未登录状态也能正常开始对话。
- 修复交付文件路径后粘连额外文本，以及输入框光标和边框频繁闪烁的问题。
- 改进 WSL 登录和 Windows PowerShell 安装器的兼容性。
