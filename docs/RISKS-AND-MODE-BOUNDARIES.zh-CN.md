# agy-live-compact v1.2.4 配置与恢复

[English](./RISKS-AND-MODE-BOUNDARIES.md) · [安装说明](../README.zh-CN.md) · [验收记录](BEHAVIOR-ACCEPTANCE.zh-CN.md)

## 各项操作如何生效

本版采用 [DSH Live Compact v1.2.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/4800a97b1953385061340ee2454c27614f13f5e6) 内核，通过[来源清单](../src/upstream/source.json) 固定 18 个上游模块。AGY 管理会话原始记录，决定何时请求原生摘要。Bridge 处理发往本地监听地址的模型请求。

| 操作 | 钩子与 MCP 的作用 | 请求经过 Bridge 时的作用 |
| --- | --- | --- |
| 入站归档 | `PostToolUse` 核对会话、步骤和工具结果。完整原文保存成功后才返回预览。结果缺失、归属不明或内容截断时保留原输出。 | 请求末尾的新文本结果与工具调用配对后也可归档。 |
| 本地小切 | 已进入会话的原文仍留在 AGY 中。 | 适配器核对完整区间，在发出的请求中用本地卡片或指针替换原文。 |
| 阶段折叠 | 钩子可在工具结果末尾附上折叠提示。MCP 能备份原文并返回目录。`appliedToHost: false` 表示原区间仍占用上下文。 | 折叠提示可以只对当次请求生效。替换前先核对授权范围、单独调用的成功回执、完整工具配对和区间指纹。 |
| 原文回读 | `find` 检索可用内容，`read` 按行返回仍在归档中的原文。 | 使用相同的工具和归档引用。 |

通过 `SPINE_MODE` 或 `cli mode` 选择默认模式。各层显式开关优先。在已安装的插件目录执行 `node --no-warnings ./dist/agy-live-compact.mjs cli mode --json` 可查看实际设置。

| 模式 | L1 入站归档 | L2 本地小切 | L3 阶段折叠 |
| --- | --- | --- | --- |
| 三层融合（`fusion`，默认） | 开 | 开 | 开 |
| 原生 Penro Loop 模式（`penro`） | 开 | 关 | 开 |
| 经典模式（`classic`） | 关 | 开 | 关 |
| 设置字段 | `ingressOffload` | `localCut` | `stageFold` |
| 环境变量 | `SPINE_INGRESS_OFFLOAD` | `SPINE_LOCAL_CUT` | `SPINE_STAGE_FOLD` |

## Windows 请求路由

以下命令从已安装的插件目录执行。`cli setup` 设置 `CLOUD_CODE_URL=http://127.0.0.1:18765`、开发环境的 `jetski.cloudCodeUrl` 及启动项。重新打开终端和开发环境后生效。独立桌面应用可以使用 `~/.gemini/compaction-spine/launch-antigravity-desktop.cmd` 启动。

```powershell
node --no-warnings ./dist/agy-live-compact.mjs cli mode fusion
node --no-warnings ./dist/agy-live-compact.mjs cli setup
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

已设置端点而监听未启动时，模型列表和对话请求可能失败。使用 `cli bridge start` 恢复服务。需要恢复直连时，执行以下命令并彻底退出、重新打开各客户端。在 `settings.json` 中把 `autoStartBridge` 设为 `false` 可关闭钩子的自动启动行为。

```powershell
node --no-warnings ./dist/agy-live-compact.mjs cli teardown
node --no-warnings ./dist/agy-live-compact.mjs cli mode penro
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

## 归档与回读

适配器先核对工具归属和完整结果，再由 `penro-ingress.js` 评估归档下限、预览、诊断摘录和收益。主动读取文件的默认下限为 12,000 个估算词元，错误结果的动态下限至少为 8,000 个词元。`ingressMinTokens` 可以提高下限。备份失败时保留原文。

用 `find` 检索，将返回的 `refId`、`line` 和可选的 `column` 分别作为 `read` 的 `target`、`offset` 和 `column`。工具调用编号也可以定位结果，编号重复时需附带序号。每页默认 160 行，长内容可以用 `nextOffset` 和 `nextColumn` 继续读取。

| 目标 | 读取内容 |
| --- | --- |
| `ingress:<callId>` | 工具结果原文 |
| `cut:<id>` | 本地小切替换的原文 |
| `fold:index` | 本会话可见的检查点 |
| `fold:<id>:catalog` | 阶段来源目录 |
| `fold:<id>#L12-L40` | 阶段归档的第 12 至 40 行 |

分叉会话继承一段事件前缀。适配器核对共享步骤、原始消息、归档预览和分叉边界，再授予父会话备份的只读权限。子会话可回读已核实的分叉前原文。无法核实的引用和父会话后来产生的结果都在授权范围之外。

## 本地小切与缓存

上游规划器使用 `selectNewestChunk` 和 `midTurnSkipReason` 选择区间。轮中默认起点为 48,000 个词元，轮末为 20,000 个词元。候选区间还需通过收益、保留窗口和完整工具组检查。`plan.js` 在本地生成卡片，超大结果可只留指针。切点之前的前缀得以保留，后缀重写仍可能影响后续缓存命中。

DSH 计量器统计消息、推理、系统文本和工具定义。供应商上报的输入用量可以作为相同前缀的基线。路由切换、历史修改或原生压缩会使这份基线失效。`engineMode` 支持 `auto`、`cloud` 和 `local`。

自动模式根据上游地址和本地代理上观察到的缓存活动选择策略。`turnEndMinGain` 默认为 0。设为正数时，若窗口仍有余量、重写量超过净节省且净节省低于该值，就推迟轮末批次。

推理前缀保护（`appendOnlyReasoningGuard`）默认为 `auto`。检测到受保护的签名或加密推理时，暂停本地小切和阶段折叠。独立工具调用的签名单独判断。设为 `on` 强制保护，设为 `off` 关闭保护。启用首轮前缀优化（`firstStepPrefix`）后，适配器可在新会话首步调整稳定指令的顺序，并在重放时核对。

用 `cli stats --review` 核对已提交的批次。在 Bridge 进程中设置 `SPINE_OBSERVE_CUTS=1` 后，可以通过 `cli economics --json` 对比供应商上报的相邻用量样本。

## 阶段折叠

上游 `PenroSessionController` 判断折叠条件、授权区间、生成目录并管理重试。当前 `<live_compact_notice>` 列出可处理的区块。单独调用 `mcp_agy-live-compact_spine_context`，使用 `fold` 或 `replace`，按提示顺序提交 1 至 8 项变更。用 `start_id` 和可选的 `end_id` 指定同一区块内的连续范围。纳入区间内所有同类条目，遵守用户消息和受保护区间的边界。

## 原生摘要与雷霆路径

AGY 控制模型选择、压缩时机和通用重试。默认摘要路径先备份原文。输入估算超过摘要窗口的 82% 时，适配器在本地提取事实及首尾线索来缩短输入。若原始估算超过 64,000 个词元且上游明确报告超窗，尚未缩短的请求可以缩短后重试一次。

DSH Live Compact 的[雷霆路径](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/4800a97b1953385061340ee2454c27614f13f5e6/thunder.js) 是实验性模型摘要模式，默认关闭。Bridge 进程继承 `SPINE_THUNDER=1` 后，会为识别出的 Code Assist 检查点请求备份历史，保留 AGY 的摘要指令。在发送一次摘要请求之前，先选择输入内容。

- 附上全文（`attach`）适用于公共前缀至少覆盖上次文本的 90% 且符合模型限制的情况。
- 少发（`send-less`）适用于缺少上次前缀或匹配不足 90% 的情况，发送任务、已提取事实和其余待摘要正文。`SPINE_THUNDER_MODEL` 默认为 `flash`。设为 `27b` 时，前缀超过 80,000 个词元也会选择少发。

响应头 `x-spine-thunder` 记录本次选择。请求无法识别或备份失败时，原样转发。

## 网络与本地存储

转入 Bridge 的请求正文和授权头由本机 Node.js 进程处理。按进程分流的虚拟专用网络、防火墙或代理规则需要允许 Node.js 出站。归档可能含有工作区数据，默认目录为 `~/.gemini/compaction-spine`，可通过 `SPINE_SHADOW_DIR` 更改。

SQLite 存储结构 322 保留 321 版归档。新提交的小切记录完整区间的指纹。缺少指纹的旧条目仍可回读，重放时会跳过。检索索引支持词干匹配和子串匹配。卸载插件后默认归档仍保留在本机。

本版使用 Node.js 的 HTTPS 客户端，代理设置可能与桌面客户端不同。默认订阅上游为 `daily-cloudcode-pa.googleapis.com`，备用域名为 `cloudcode-pa.googleapis.com`。若本机网络阻断该路由，使用 `cli teardown` 恢复原端点。
