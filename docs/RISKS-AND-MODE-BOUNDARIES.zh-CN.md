# agy-live-compact v1.4.4 配置与恢复

[English](./RISKS-AND-MODE-BOUNDARIES.md) · [安装说明](../README.zh-CN.md) · [验收记录](BEHAVIOR-ACCEPTANCE.zh-CN.md)

## 各项操作如何生效

本版采用 [DSH Live Compact v1.4.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38) 内核，通过[来源清单](../src/upstream/source.json) 固定 40 个上游模块。AGY 管理会话原始记录，决定何时请求原生摘要。Bridge 处理发往本地监听地址的模型请求。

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

## macOS 上的 Bridge

全局安装后，从桌面应用侧栏打开「Live Compact」，开启「Bridge」。插件会为当前用户创建 `~/Library/LaunchAgents/com.agy.live-compact.bridge.plist`。登录任务使用启动 MCP 的可执行文件，支持桌面应用内置的 `agy-node` 运行方式。

本地监听通过健康检查后，插件通过 `launchctl` 为当前图形登录会话设置 `CLOUD_CODE_URL`。已有模型地址优先。按 **⌘Q** 完全退出 AGY，再从访达或程序坞打开。使用命令行时请重新启动终端应用。下次登录时，登录任务会先验证监听，再重新设置地址。

在已安装的插件目录运行 `./bin/agy-runtime cli bridge status --json`。登录任务启动的监听器会显示 `owner: "startup"`。启动脚本依次查找 `PATH` 中的 `agy-node`、`~/Library/Application Support/Antigravity/bin/agy-node` 和 `node`。下文命令中的 `node --no-warnings ./dist/agy-live-compact.mjs` 均可换成 `./bin/agy-runtime`。

关闭开关会移除插件登记的登录项，清除仍与插件写入值匹配的地址。已登记的 AGY 进程可继续透传请求，在此期间重新开启可以复用原端口。停用插件时会记住本次安装的开关选择。卸载时会清理注册信息，离线卸载则在下次登录时检查并清理。

## Windows 上的 Bridge

全局安装后，在桌面应用侧栏打开「Live Compact」。首次安装时「Bridge」默认关闭。开启后，插件为当前用户登记普通权限的登录任务。监听就绪后，插件将用户级 `CLOUD_CODE_URL` 设为回环地址。读取该变量的其他进程也会继承此地址。若已有用户级或系统级模型地址，插件保留原值，开关保持关闭。

首次开启后请完全退出 AGY，再正常打开。后台实例可能让新窗口沿用旧语言服务和旧端点。Windows 登录时可以同时启动登录任务和其他应用。

| 在 AGY 中的操作 | 结果 |
| --- | --- |
| 在「插件 → 已安装」中停用再启用 | 保留本次安装的开关选择。已接入的会话可在原连接恢复压缩。停用期间启动的 AGY 需在下次完整启动时读取恢复后的地址。 |
| 手动关闭 Bridge | 再次停用、启用插件时仍保持关闭。 |
| 卸载后重装 | 新安装的开关默认关闭，保留本地归档。 |

关闭开关、停用或卸载都会撤销登录任务。用户地址仍与插件写入值完全匹配时才会被清除。已登记的语言服务可继续透传请求，直到最后一个服务退出。若卸载时任务进程已经停止，下次触发任务时会检查安装目录并清理旧设置。

## Linux 上的 Bridge

全局安装后，在桌面应用侧栏打开「Live Compact」，开启「Bridge」，注销并重新登录桌面，再从新会话打开 AGY。Bridge 监听本地回环端口，通过健康检查后才设置 `CLOUD_CODE_URL`。

使用 systemd 用户服务管理器时，插件在 `$XDG_CONFIG_HOME`（默认 `~/.config`）下安装 `systemd/user/agy-live-compact-bridge.service` 和 `environment.d/80-agy-live-compact-bridge.conf`。服务在监听就绪后通知管理器。由用户服务管理器启动的应用会继承模型地址。

没有用户服务管理器时，插件登记 `autostart/agy-live-compact-bridge.desktop`，并在 `~/.profile` 中添加带标记的模型地址配置段。这条路径要求桌面支持 XDG 自启动并读取登录配置。未继承 `CLOUD_CODE_URL` 的终端和启动器可使用下文的进程级启动命令。

停用插件会撤销本次安装添加的配置并记住开关选择。重新启用同一次安装后，AGY 启动插件时会恢复该选择。卸载时会清理配置，离线卸载后在下次登录时清理。已有会话可能在注销前继续保留原有环境变量。

## 监听进程的生命周期

在同一次系统登录期间，macOS、Windows 和 Linux 上的 Bridge 可以在 AGY 重启期间保持可用。工作区安装和其他平台由 MCP 进程托管工作进程。

多个宿主竞争同一端口时，由操作系统决定绑定归属，其余宿主等待重试。MCP 输入关闭后，进程会释放自己持有的资源。关闭桌面窗口后，后台进程仍可能运行。

工作进程崩溃或连续丢失心跳时，宿主会在等待后重启，并在反复失败时延长间隔。心跳独立于上游响应。恢复过程可能中断正在传输的响应。每次工作进程重启都会重新计数。

宿主按入口文件的哈希识别更新，版本号相同时也会检查。宿主保留端口，等待在途请求结束，并通过私有通道验证新版。验证通过后才切换新连接。验证失败时旧版继续服务，宿主稍后重试。接管后 10 秒内异常退出，可从内存恢复上一份可用代码。宿主退出后释放这份副本。

旧版 Windows 登录实例首次升级时，更新后的 MCP 服务先试运行新工作进程，核对任务、实例、进程和监督进程，再等待空闲并重新绑定端口。首次交接有短暂间隔。后续升级在宿主内部切换工作进程。可在 `cli bridge status --json` 中查看 `liveUpgrade` 和 `updateAvailable`。

## 追踪一次生成请求

在目标会话发送消息之前和收到完整回复之后，各运行一次 `/live-compact-doctor`。另开的终端可能查到其他监听实例。要查看原始计数，请在目标进程的环境中，从已安装的插件目录运行以下命令。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli bridge status --json
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

对比 `bridge.owner`、`port`、`pid` 和 `instance`，有 `workerStartedAt` 时还要对比工作进程的启动时间。任一项变化或计数回落后都应重新取基线。缺失的计数按未知处理。缺少启动时间时，难以排除两次采样之间发生过重启。其他会话也可能共享这些计数。

| `bridge` 中的字段 | 计数增长的含义 |
| --- | --- |
| `receivedRequests` | 收到业务请求。健康检查、统计和内部关闭请求除外。 |
| `receivedGenerations` | 识别出一次生成请求，即使随后被拒绝或中断也会计入。 |
| `generationRequests` | 一次上游上传已写完。摘要重试单独计数。 |
| `successfulGenerations` | 上游返回完整的 2xx 响应，Bridge 已向客户端写完响应。 |
| `shortenedGenerations` | 成功请求发出的正文比规范化后的原始 JSON 占用更少的 UTF-8 字节。 |

若仅入站计数增长，先查看 `activeRequests`。请求结束后再排查取消、路由、代理选择和连接错误。一次入站可能产生多次上游发送。

`alive` 表示监听可用。已发送次数增长而成功次数未变时，检查错误或流中断。成功次数增长而缩短次数未变时，核对当前处理层、历史长度、推理保护和折叠回执。实际词元用量和缓存读取量以供应商上报的数据为准。

## 会话压缩策略

面板提供暂停和恢复按钮。高级设置可选择本会话的策略或禁用本会话压缩。待接入的历史会话以只读方式打开，AGY 从会话存储恢复统计。`/live-compact status` 的 `l3SinceAttach` 记录本次接入以来的主请求、策略评估、折叠提示、提交和实际折叠次数。

在 AGY 桌面应用打开「Live Compact」，明确选择目标会话。面板显示当前用量、峰值、上下文窗口、缓存命中率、各层预计节省和处理次数、原生压缩次数、复用间隔（`tau`，单位为步）及预计回读概率（`offload_q`）。缓存统计只采用上报缓存读取量的请求。统计输入包括普通输入、缓存读取和缓存写入。

Bridge 接手已有会话时，「预估节省费用」沿用先前的估值。旧记录缺少每次请求实际复用的历史片段，无法逐笔还原。此后，每次请求成功完成并返回有效用量，Bridge 就按该次模型费率结算。入站归档首次少发的内容按输入价计算，后续复用的预览和缩短的历史按缓存读取价计算。仅使用钩子时，每份新预览仍计一次输入收益。

同一批次中重叠的后缀只计一次重写费用。计费量同时受重写范围和实际未命中缓存的输入量限制。能匹配上一次请求的历史前缀时，还会排除本次追加的输入。缓存读数缺失时，跳过无法估算重写成本的首次收益和扣费，后续复用仍计收益。负值表示累计预估重写开销暂时超过收益。

发送命令时，在当前 `lastUserInput` 中单独写一行 `/live-compact` 命令。也可以在终端指定准确的会话编号。默认子命令为 `status`。空编号、占位符、路径形式或未知编号都会被拒绝。

```text
node --no-warnings ./dist/agy-live-compact.mjs cli session <id> [status|enable|disable|freeze|unfreeze|preset latest|vnext|paper-v1|experimental|inherit] --json
```

`freeze` 暂停新的入站归档、本地小切、折叠提示和提交。已有卡片与摘要、`read`、`find` 及原生压缩仍然可用。`unfreeze` 可解除暂停。其他引擎接管后（`standDown`），会话设置的写入会被拒绝。

`enable` 和 `disable` 控制会话的启用状态，独立于 `freeze` 控制的暂停状态。已暂停的会话重新启用后仍需手动恢复压缩。`preset inherit` 可恢复跟随设置。以上状态或策略变化会作废尚未消费的折叠授权和待绑定回执。macOS、Windows 和 Linux 上的 Bridge 开关控制跨会话的请求路由。

Bridge 开启时，暂停或禁用会话、关闭单个压缩层会停止相应范围内的新增操作。已提交的归档预览、小切和折叠会继续应用于匹配的历史。用户编辑过的区间保留当前内容。关闭 Bridge 后，请求交回 AGY 处理。

| 策略 | 成本和活跃工作保护 | 折叠与检索 |
| --- | --- | --- |
| 自动调节（`latest`，默认，别名 `vnext`） | 已知标准模型的 `lambda` 从 1 起，轻量模型和未列价云模型从 2 起。活跃工作触发倍率 `activeWorkHysteresis` 默认为 2，可设为正数。 | 符合条件的摘要合并可合计净收益。`find` 达到 20 条匹配时返回前 20 条、`truncated: true` 和缩小范围的提示。 |
| 论文基准（`paper-v1`） | `lambda` 固定为 1，活跃工作触发倍率固定为 2。 | 逐段核对净收益。超过 20 条匹配时返回错误。 |
| 实验功能（`experimental`） | 沿用自动调节的默认倍率。 | 支持事实纠正和原位改写。按压缩间隔跟踪归档，逐步降低旧回读的影响，在安静轮次恢复复用间隔。检索达到 20 条时截断。 |

使用自动调节（`latest`）时，按非空正文的实际来源记录回读。入站归档按原始来源匹配跟踪记录，其他归档的同一来源每轮最多记一次，翻页和别名都归到同一来源。浏览目录、读取失败和搜索无结果均不增加惩罚。自动调节会累计归档回读反馈。仅实验功能（`experimental`）会降低历史反馈的权重。

归档轮换后保留会话累计次数和节省量。最近 1,024 条已淘汰的引用用于去重。更早的引用再次归档时可能重新计数。旧版本已删除且没有计数记录的归档无法追溯。

### 高级设置

面板仅把改动过的有效字段写入全局 `settings.json`。留空或恢复默认会继续继承环境变量或默认值。会话策略优先于 `penroPreset`。

| 分组 | 字段 |
| --- | --- |
| 会话控制 | `engineMode`、`billingMode`、`showStatusPill`、`appendOnlyReasoningGuard`、`firstStepPrefix`、`statelessResponsesRoutes` |
| 入站归档与阶段折叠 | `ingressOffload`、`ingressMinTokens`、`stageFold`、`penroUsableWindow`、`penroPreset`、`activeWorkHysteresis`、`foldConservatism` |
| 小切限制与冷却 | `localCut`、`minTokens`、`keepRounds`、`pointerTokens`、`chunkMin`、`chunkMax`、`turnEndMinGain`、`keepRoundTokens`、`bigGate`、`cooldownMs` |
| 大压缩与重试 | `thresholdRatio`、`headroomTokens`、`retainTokens`、`maxOverflowRetries` |

「启用本地确定性小切」控制 `localCut`。选择「继承默认」会沿用模式和环境变量决定的状态。语言选择器支持 30 种语言和地区设置，预览后保存即可记住选择。

计费模式 `billingMode` 默认为自动识别（`auto`）。按词元计费的服务可选 `metered`，包括通过本地中转访问的云服务。本地推理可选 `local`，包月服务可选 `flat`。这两种模式在窗口充足时优先保留 KV 缓存，新工具结果仍可入站归档。接近上限时可以紧急折叠。折叠不可用时，仍可在轮末执行符合条件的小切。

`penroUsableWindow` 以词元为单位限制可用窗口。正整数至少为 4,096，只能收紧宿主上限。填 `0` 表示跟随宿主上限，清空则继承环境变量或默认值。

关闭 `showStatusPill` 后隐藏状态指示并停止相应轮询，命令和压缩仍然可用。AGY 调度主会话及子代理的原生压缩。在上游 DSH 中，独立预设可以继承根配置的阈值，也可由预设或模型策略覆盖。以 200,000 个词元的窗口为例，余量充足时，比例 0.25 对应 50,000 个词元的触发线。[上游阈值测试](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/d746c7832cc1dbfbee30de8cde146fc4d8575c38/test/subagent-threshold.test.mjs)

其他压缩引擎接管会话时，面板隐藏会话状态指示。页面可见时每 8 秒检查一次归属，Live Compact 恢复接管后重新显示。显式关闭 `showStatusPill` 会停止这项检查。

### 原生压缩后接续进度

插件参考最近 20 次正向输入增长，每次最多计 12,000 个词元。默认预警上限为 450,000 个词元，每个压缩周期最多提醒一次，提前量为 12,000 至 24,000 个词元。较小的策略窗口或命令行压缩阈值会下调预警线。

模型可使用 `checkpoint` 保存摘要、决定、约束、文件和后续步骤。压缩完成后，`PreInvocation` 在原会话中恢复一次最近的进度和最多 12 条本地归档引用。模型没有保存进度时，仅恢复可用引用。暂停压缩期间停止预警和新进度保存，已有进度仍可恢复。

## 归档与回读

Bridge 的规划线程按顺序执行归档写入。处理超长工具结果时，命令行工具会将钩子交给独立线程执行，核对已保存的原文后再返回预览。写入失败或会话归属变化时，AGY 保留原文。

工具可使用 `agy-live-compact/tool-operation` 导出的 `toolOperation`，在宿主返回的元数据中声明本次操作。版本 1 的读保护要求同时满足 `operation: "read"`、`mutates: false` 和 `resultKind: "content"`。程序化调用的每个已完成子调用都要满足读取条件。旧工具仍可使用展示提示和上游读取工具清单。

适配器先核对工具归属和完整结果，再由 `penro-ingress.js` 评估归档下限、预览、诊断摘录和收益。主动读取文件的默认下限为 12,000 个估算词元，错误结果的动态下限至少为 8,000 个词元。`ingressMinTokens` 可以提高下限。备份失败时保留原文。

符合条件的 JSON 和 NDJSON 表格可预览数据行，也可与上次结果对比。仅当本会话中的调用编号唯一、前后结果可核验时才显示变化，其余情况展示本次结果。回读核验通过的小切或折叠记录时，还可附上匹配的工具原文片段。

只有单独占一行的 `[... tool result middle pruned ...]` 才会被识别为 AGY 裁剪标记。推理前缀受保护时，如果直接追加会达到压缩线，合规预览仍低于压缩线，自动调节（`latest`）可提前归档末尾新产生的成功搜索或命令结果。归档下限和收益检查仍然生效。

用 `find` 检索，将返回的 `refId`、`line` 和可选的 `column` 分别作为 `read` 的 `target`、`offset` 和 `column`。工具调用编号也可以定位结果，编号重复时需附带序号。每页默认 160 行，长内容可以用 `nextOffset` 和 `nextColumn` 继续读取。

| 目标 | 读取内容 |
| --- | --- |
| `ingress:<callId>` | 工具结果原文 |
| `cut:<id>` | 本地小切替换的原文 |
| `official:<id>` | 本会话或已核验继承范围内的原生摘要所对应的压缩前原文 |
| `fold:index` | 可见检查点，每条原生摘要优先采用末尾附加的最新备份指针 |
| `fold:<id>:catalog` | 阶段来源目录 |
| `fold:<id>#L12-L40` | 阶段归档的第 12 至 40 行 |

分叉会话继承一段事件前缀。适配器核对共享步骤、原始消息、归档预览和分叉边界，再授予父会话备份的只读权限。子会话可回读已核实的分叉前原文。无法核实的引用和父会话后来产生的结果都在授权范围之外。

继承原生摘要备份时，分叉链的每一层都要保留已完成的检查点及其来源。适配器对照原始摘要回执，并在回读时再次核对归档内容。单独引用一个备份编号无法获得回读权限。

## 本地小切与缓存

对费率未知的模型，缺少缓存读数时，只有供应商独立上报的输入量和输出量之和与总量相符，控制器才会推算缓存读取量为零。Gemini 回执中的输入量已包含缓存写入量。用量数据不全时，Bridge 仍可据此估算上下文压力。

当 AGY 能确认直属子代理及其所属的父会话轮次时，本地小切可在卡片上记录子代理的状态。适配器先核对原始用户消息，再重放已有的小切记录。同一轮中再次调用已结束的子代理时，卡片可以重新显示其运行状态。[AGY 钩子事件](https://antigravity.google/docs/hooks/)

当整批收益无法精确计算时，上游规划器会估算剩余可压缩历史的节省上限，继续检查缓存重写比例。

阶段折叠优先为已完成的工作生成摘要。上游规划器根据可用窗口和阶段折叠状态调整小切起点，默认停切线 `bigGate` 跟随可用窗口。显式设置的正整数 `minTokens` 和 `bigGate` 优先。窗口压力较低时，规划器保护近期轮次，让小切和折叠错开执行。通过收益与工具配对检查后，规划器在本地生成卡片或指针。切点之前的前缀得以保留，后缀重写仍可能影响后续缓存命中。

DSH 计量器统计消息、推理、系统文本和工具定义。供应商上报的输入用量可以作为相同前缀的基线。路由切换、历史修改或原生压缩会使这份基线失效。`engineMode` 支持 `auto`、`cloud` 和 `local`。

自动模式根据上游地址、订阅提供方及缓存读写情况判断。`turnEndMinGain` 和 `SPINE_TURN_END_MIN_GAIN` 均未设置时，云端或已观察到缓存活动的代理路由在窗口有余量时会推迟重写量超过净节省 8 倍的批次。设为 0 可关闭这项检查。设为正数则改用净减下限，仅在有余量、重写量超过净节省且净节省低于下限时推迟。

推理前缀保护（`appendOnlyReasoningGuard`）默认为 `auto`。检测到受保护的签名或加密推理时，暂停本地小切和阶段折叠。Gemini 普通文本和工具调用即使带有 `thoughtSignature`，仍可参与压缩。设为 `on` 强制保护，设为 `off` 关闭保护。保护状态变化时，`spine-decisions.jsonl` 的 `append-only` 记录会标明原因，包括强制开启（`forced`）、受保护的推理（`protected-replay`）、路由保护（`responses`）和解除保护（`inactive`）。启用首轮前缀优化（`firstStepPrefix`）后，适配器可在新会话首步调整稳定指令的顺序，并在重放时核对。

匹配的 pi-ai v2 回放元数据、带签名或遮蔽的思考内容以及受保护的 Responses 路由也会触发保护。`settings.json` 中的 `statelessResponsesRoutes` 默认为 `[]`。自动模式下，显式列出的 `provider` 与 `model` 必须精确匹配，并通过会话和来源核对。助手历史只能含明文或工具调用，不能带有不透明状态、签名或续接标识。每次请求都会重新检查。

用 `cli stats --review` 核对已提交的批次。在 Bridge 进程中设置 `SPINE_OBSERVE_CUTS=1` 后，可以通过 `cli economics --json` 对比供应商上报的相邻用量样本。

## 阶段折叠

控制器统一评估候选历史的收益，保留后缀的重写成本只计一次。常规折叠提示最多列出 4 个区间，提示本身不超过 800 个词元。每个区间分别扣除来源目录和预计摘要的开销。如果最早一组的净收益过低，控制器可以继续评估后面的区间。宿主通知会分隔区间，当前用户轮次仍会延续。

提交超限时，根据返回的条数、合法区间或摘要预算修正，并遵循剩余重试次数。同一轮中两次被拒后会暂停本轮折叠，继续执行任务，等待新提示。

折叠完成后，常规提示暂停 8 步。同一轮中连续忽略提示时，间隔依次为 8、16、32 步。上下文压力紧急时，若扣除调用和回执的开销后仍能净释放至少 256 个词元，控制器可在折叠后的间隔内允许直接调用。成功的单独检索可在原授权范围内保留一次后续操作机会，省去重复的紧急提示。

上游 `PenroSessionController` 判断折叠条件、授权区间、生成目录并管理重试。当前 `<live_compact_notice>` 列出可处理的区块。单独调用 `mcp_agy-live-compact_spine_context`，使用 `fold` 或 `replace`，遵循当前提示的数量上限，按列出顺序提交变更。常规折叠每批最多 4 项，紧急或价格阶梯触发时最多 8 项。用 `start_id` 和可选的 `end_id` 指定同一区块内的连续范围。纳入区间内所有同类条目，遵守用户消息和受保护区间的边界。

对于 `A..B`，可以传入 `start_id: "A", end_id: "B"`。`end_id` 为空或省略时，也可以将整段范围粘贴到 `start_id`。普通并行调用须改为单独调用。若提示带外 MCP 调用，在该路由改用 `read` 和 `find`，停止重试折叠。

首次识别反向 MCP 工具调用后，当前路由停止发送阶段折叠提示。入站归档、本地小切和其他模型路由的折叠提示继续按各自的规则运行。

- **删除区间。** `text: null` 先归档原文，再留下 `<live_compact_deleted/>` 和 `[shadow:fold:<id>]` 指针。区间仍须具备删除权限。
- **合并不相邻摘要。** 同一次调用中删除前一条摘要，并在后一个区间写入合并后的正文，保留中间的工作。来源链接并入保留的目录。所有涉及的区间都只含摘要时，自动调节和实验功能可合计净收益。
- **纠正事实。** 使用实验功能（`experimental`）时先回读证据，再以 `correction: true` 对一条已完成摘要提交一项变更。只有这种操作可免除折叠提示要求。首尾编号须相同，也可省略 `end_id`。正文为不超过 32,000 字符的非空纯文本，不能含 `<penro_directory>` 标签。单独调用的成功回执允许在末尾追加纠正，保留原摘要。Bridge 重放前仍须绑定回执并核对指纹。
- **原位改写。** 使用实验功能（`experimental`）时，`override: true` 允许改写一条已授权的摘要，即使长度没有减少。该项变更可跳过最低净减检查，仍需折叠提示和有效备份。纠正和原位改写只能选一项。`pending: true` 表示变更仍待绑定。

## 原生摘要与雷霆路径

AGY 提供完整上下文窗口。适配层采用 DSH 0.4.0-rc.1 的压力计算规则。按比例计算历史保留量时，消息预算仍会扣除输出预留量。可在全局配置或匹配的 `modelPolicies` 条目中设置 `minSummaryTokens`，限制默认摘要输出上限的收缩幅度。

AGY 决定压缩时机和通用重试。专用摘要服务商和模型由 DSH 原生宿主配置，Bridge 采用 AGY 选定的模型。原文备份超过 `shadowMaxBytes` 时，Bridge 透传原请求并保留旧归档。完成备份后，若输入估算超过摘要窗口的 82%，默认摘要路径会在本地缩短输入。若原始估算超过 64,000 个词元且上游明确报告超窗，尚未缩短的请求可以缩短后重试一次。

`maxOverflowRetries` 默认为 1，设为 0 可关闭这次重试。适配器根据 `thresholdRatio`（默认 0.8）和 `headroomTokens` 估算上下文压力。`modelPolicies` 中精确匹配 `provider` 和 `model` 的条目可覆盖这两个值。摘要输入预缩减的触发线固定为 82%，`retainTokens` 控制保留最近完整轮次的预算。`forceCurrentModel` 和 `compactionRetries` 由 AGY 管理。

在受保护的回放路由上，DSH 可将默认预留空间缩减到消息预算的 15%，下限为 16,384 个词元。新工具结果的入站归档与摘要预算采用同一条调整后的压力线。显式配置的预留空间和模型策略优先，宿主指定的输出上限优先于默认摘要上限。AGY 实际替换历史后才计入原生压缩次数，匹配的会话事件与 Bridge 回执只计一次。

DSH Live Compact 的[雷霆路径](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/d746c7832cc1dbfbee30de8cde146fc4d8575c38/thunder.js) 是实验性模型摘要模式，默认关闭。Bridge 进程继承 `SPINE_THUNDER=1` 后，会为识别出的 Code Assist 检查点请求备份历史，保留 AGY 的摘要指令。在发送一次摘要请求之前，先选择输入内容。

- 附上全文（`attach`）适用于公共前缀至少覆盖上次文本的 90% 且符合模型限制的情况。
- 少发（`send-less`）适用于缺少上次前缀或匹配不足 90% 的情况，发送任务、已提取事实和其余待摘要正文。`SPINE_THUNDER_MODEL` 默认为 `flash`。设为 `27b` 时，前缀超过 80,000 个词元也会选择少发。

响应头 `x-spine-thunder` 记录本次选择。请求无法识别或备份失败时，原样转发。

## 网络与本地存储

转入 Bridge 的请求正文和授权头由本机 Node.js 进程处理。按进程分流的虚拟专用网络、防火墙或代理规则需要允许 Node.js 出站。归档可能含有工作区数据，默认目录为 `~/.gemini/compaction-spine`，可通过 `SPINE_SHADOW_DIR` 更改。

SQLite 存储结构 322 保留 321 版归档。新提交的小切记录完整区间的指纹。缺少指纹的旧条目仍可回读，重放时会跳过。检索索引支持词干匹配和子串匹配。卸载插件后默认归档仍保留在本机。

`settings.json` 中的 `upstreamProxy` 优先于 `SPINE_UPSTREAM_PROXY`。后续请求会重新读取文件，环境变量取自进程启动时。`bridge.proxyRoute` 显示最近选择的路由。更换代理后，新请求采用新连接池，已有响应可继续传输。

| 路由 | 行为 |
| --- | --- |
| `auto` | 默认按目标协议查找 `HTTPS_PROXY` 或 `HTTP_PROXY`，再查 `ALL_PROXY`，支持小写变量。在 macOS 和 Windows 上，接着查找系统手动代理设置，默认每 2 秒刷新。 |
| `direct` | Node.js 直连，系统域名解析、NRPT、VPN、TUN 和透明路由仍可生效。依赖本机解析的 Gemini Tunnel 需要保留本地解析路径。 |
| `ide` | 读取已识别的开发环境配置 `http.proxy` 和 `http.noProxy`。多份配置冲突时拒绝选择。 |
| HTTP 或 HTTPS | HTTPS 上游使用 CONNECT，HTTP 上游使用正向代理。支持基本认证。代理与上游证书均须受当前 Node.js 环境信任。 |
| `socks5://` 与 `socks5h://` | 前者在本地解析域名并发送地址，后者交给代理解析。均可免认证或使用用户名和口令。解析位置会影响域名分流和虚拟地址映射。 |
| `noProxy` 与 `NO_PROXY` | 支持主机、域名、端口、通配符和字面地址的 CIDR 网段。回环上游自动直连。指回 Bridge 的上游或代理会被拒绝。 |

macOS 按 `scutil --proxy` 的结果选择对应的 HTTP 或 HTTPS 代理。对应协议的代理未开启时，可使用 SOCKS5 并由代理解析域名。系统例外列表和排除简单主机名的设置均生效。LaunchAgent 继承图形登录会话的环境。仅在终端中设置的代理可通过 `settings.json` 的 `upstreamProxy` 指定。

Clash、Mihomo、v2rayN 和 sing-box 可提供 HTTP 或 SOCKS5 出口。使用 PAC 或自动发现时，请显式指定代理地址。Bridge 支持 HTTP Basic 认证和 SOCKS5 匿名或用户名密码认证。

反向代理地址可含路径前缀。使用 HTTP 或 HTTPS，省略登录信息、查询参数及片段。代理或上游设置无效时中止转发。请求正文无法解析时原样透传。

新建直连默认订阅上游的连接时，Bridge 等待 TLS 握手完成后才发送请求。遇到指定的域名解析或拨号错误、连接重置或握手超过 4 秒，且尚未发送任何请求头和正文时，允许尝试一次官方备用域名。代理、自定义反向代理、复用连接、证书错误、客户端取消、HTTP 429 或上传后断开均不会触发这次重试。

## 恢复旧版设置

旧版持久安装留下路由或启动项时，使用原来的归档目录，在旧版托管进程之外执行下列命令。核对结果后完全退出旧终端和 AGY，再从原入口启动。日常管理使用 AGY 的插件管理界面。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli teardown
```

## 进程级路由对照

从已安装的插件目录选择以下一条命令启动新进程。客户端参数放在 `--` 之后。先退出后台实例，已有桌面实例可能接管新窗口并沿用旧端点。

```sh
node --no-warnings ./dist/agy-live-compact.mjs launch cli --
node --no-warnings ./dist/agy-live-compact.mjs launch app --
node --no-warnings ./dist/agy-live-compact.mjs launch ide --
```

启动器等待临时回环端口就绪，再把地址传给新进程。子进程继承原代理设置，将本地地址加入排除列表。命令行对照使用 `--no-server`。`CLOUD_CODE_URL` 和 `GOOGLE_GEMINI_BASE_URL` 分别处理。自定义上游与继承地址冲突时拒绝启动。

v1.2.4 的三端对照在上述临时路由下均观察到请求缩短。启动器异常退出时，仍处于连接状态的 MCP 进程可接管原端口。停用或卸载后，退出实验客户端即可释放临时端点。[验收记录](BEHAVIOR-ACCEPTANCE.zh-CN.md) 分别列出了临时路由与普通启动的结果。
