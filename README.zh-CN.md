# agy-live-compact v1.4.4

[English](./README.md) · [配置与恢复](docs/RISKS-AND-MODE-BOUNDARIES.zh-CN.md) · [验收记录](docs/BEHAVIOR-ACCEPTANCE.zh-CN.md)

这是 [DSH Live Compact v1.4.4](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38) 面向 Google Antigravity 的社区移植版，支持命令行、桌面应用和集成开发环境。工具返回大段内容时，插件先在本机保存原文，再向模型提供预览。需要核对细节时，智能体可以检索归档，按行回读原文。

## 安装

使用 Antigravity CLI 1.6.5 或更高版本安装默认分支。macOS 桌面应用自带 `agy-node`。单独使用命令行时，请将 Node.js 22.16 及以上版本或 24 长期支持版加入 `PATH`。[命令行运行时说明](https://antigravity.google/docs/changelog/#rel-cli-1.6.5)

```sh
agy plugin install https://github.com/Yuzuriha03/agy-live-compact
```

在 AGY 中打开新会话后，工具执行完成时，`PostToolUse` 钩子会归档符合条件的结果。AGY 启动的 MCP 服务负责检索与回读。这两项能力都可以独立于 Bridge 使用。

如需指定版本，在本地仓库切换到对应标签，然后在仓库根目录执行 `agy plugin install .`。仓库的 `dist/` 目录已包含构建好的入口文件。

| 管理插件 | 命令 |
| --- | --- |
| 停用 | `agy plugin disable agy-live-compact` |
| 启用 | `agy plugin enable agy-live-compact` |
| 卸载 | `agy plugin uninstall agy-live-compact` |

## 压缩发往模型的请求

模型请求经过 Bridge 时，本地小切与阶段折叠才能实际缩短发送的历史。原生压缩的时机由 AGY 决定。

**Bridge 默认关闭。** 在 macOS、Windows 或 Linux 上全局安装后，打开 AGY 桌面应用侧栏的「Live Compact」，开启「Bridge」。

- **macOS** 使用当前用户的 LaunchAgent。按 **⌘Q** 完全退出 AGY，再从程序坞或访达打开。使用命令行时，重新打开终端应用，让新会话继承模型地址。
- **Windows** 使用当前用户的登录任务。请完全退出 AGY，包括后台实例，再正常启动。
- **Linux** 使用 systemd 用户服务和 `environment.d`。没有用户服务管理器时，插件使用 XDG 自启动，并在 `~/.profile` 中添加带标记的配置段。请注销并重新登录，再从新会话打开 AGY。

监听就绪后，插件将用户会话的 `CLOUD_CODE_URL` 设为本地回环地址。继承该变量的应用也可使用此地址。已有的模型地址优先。

在「插件 → 已安装」中可以停用、启用或移除插件。停用时会记住本次安装的开关选择，并撤销插件添加的自启动和路由设置。重新启用会恢复原选择。全新安装时 Bridge 默认关闭。

在目标会话中，于一轮对话前后分别运行 `/live-compact-doctor`，比较同一监听实例和工作进程的计数。`successfulGenerations` 增长说明已收到完整的成功响应。`shortenedGenerations` 增长说明成功请求的正文实际缩短。词元用量和缓存命中率另行计量。

## 压缩原理

三层压缩均来自 DSH Live Compact。适配器将 Gemini 消息映射为 DSH 事件，在本机保存 Shadow 备份，重放前逐段核对原文。备份失败时保留原文。

| 处理层 | 触发时机 | 模型收到的内容 |
| --- | --- | --- |
| L1 入站归档 | 工具执行完成，结果达到归档下限且预览能节省足够空间。 | 预览和原文引用。 |
| L2 本地小切 | 轮中或轮末，较早的完整历史区间符合小切条件。 | 本地生成的卡片或指针。保留切点之前的前缀，这一步无需调用模型。 |
| L3 阶段折叠 | 策略提示折叠，模型单独调用工具提交合规摘要。 | Bridge 核对相应回执后，用摘要和原文目录替换对应区间。 |

| 模式 | 入站归档 | 本地小切 | 阶段折叠 |
| --- | --- | --- | --- |
| 三层融合（`fusion`，默认） | 开 | 开 | 开 |
| 原生 Penro Loop 模式（`penro`） | 开 | 关 | 开 |
| 经典模式（`classic`） | 关 | 开 | 关 |

使用 `/live-compact-mode` 查看或切换模式。各层显式设置优先。阈值、缓存保护、代理和恢复方法见[配置指南](docs/RISKS-AND-MODE-BOUNDARIES.zh-CN.md)。

## 会话控制

打开「Live Compact」，选择目标会话，即可查看当前用量、峰值、上下文窗口、预计节省和缓存命中率。这里选择的压缩策略仅作用于本会话。

开启首轮前缀优化后，面板分别显示会话首步和最近一次原生压缩后首步的缓存读数。展开「直属子代理」可查看各子代理的首步读数。合计命中率等于符合条件的子代理缓存读取总量除以实测输入总量。

每次请求成功完成并返回用量后，Bridge 按该次请求的模型费率累计预估节省费用。每次复用压缩后的历史都会增加收益。受影响的历史后缀只扣一次重写费用，扣费上限取决于实际缓存读数。后续复用可以逐渐抵消先前的重写开销。

| 命令 | 对本会话的作用 |
| --- | --- |
| `/live-compact status` | 查看用量、当前策略、压缩状态和本次接入以来的阶段折叠活动。 |
| `/live-compact disable`、`/live-compact enable` | 禁用或启用本会话，保留暂停状态。 |
| `/live-compact freeze`、`/live-compact unfreeze` | 暂停或恢复压缩，期间仍可回读归档和执行原生压缩。 |
| `/live-compact preset latest` | 选择自动调节（别名 `vnext`）。把 `latest` 换成 `paper-v1` 可选用论文基准，换成 `experimental` 可启用实验功能。 |
| `/live-compact preset inherit` | 清除本会话的策略覆盖，恢复跟随设置。 |

在会话中单独发送一行命令。也可以从面板复制准确的会话编号，在已安装的插件目录运行下列命令。把 `status` 换成其他会话子命令即可执行对应操作。

在 macOS 上可直接运行 `./bin/agy-runtime cli session <id> status --json`，通过桌面应用自带的运行时查询会话。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli session <id> status --json
```

## 原生压缩

原生摘要成功后，Bridge 会在发往模型的对应摘要中添加经过核验的 `[shadow:official:<id>]` 引用。智能体可通过 `read` 回读最初的任务定义、映射和约束，用 `fold:index` 列出当前可见的备份。

AGY 实际替换历史后，当前会话的原生压缩次数才会增加。匹配的会话事件和 Bridge 回执只计一次。回放受保护时，适配器采用上游的压力预算，并优先使用显式指定的模型配置。

默认摘要路径先备份原文。输入估算超过摘要窗口的 82% 时，适配器会在本地缩短摘要输入。原始估算超过 64,000 个词元且上游明确报告超窗时，尚未缩短的请求可缩短后重试一次。

[雷霆路径](https://github.com/Tranquillitatis-Lab/dsh-live-compact/blob/d746c7832cc1dbfbee30de8cde146fc4d8575c38/thunder.js) 是 DSH Live Compact 的实验性模型摘要模式，**默认关闭**。当 Bridge 进程继承 `SPINE_THUNDER=1` 时，会针对识别出的摘要请求选择附上全文（`attach`）或少发（`send-less`）。两种方式都会保留 AGY 的摘要指令，只发送一次摘要请求。

每个压缩周期内，插件最多提醒模型一次保存进度。原生压缩完成后，下一次调用会在原会话中恢复最近的进度和最多 12 条归档引用。

即使版本号相同，Bridge 也会按入口文件的哈希识别更新。等待在途请求结束并验证新工作进程后，在原端口切换。若接管后 10 秒内异常退出，宿主可从内存恢复上一份可用代码。

## 归档与使用参考

归档和 `settings.json` 默认保存在 `~/.gemini/compaction-spine`。可通过 `SPINE_SHADOW_DIR` 指定其他位置。用 `find` 检索内容，再用 `read` 按返回的引用和行号核对原文。

命令行、桌面应用和开发环境中的分叉会话，都要先核对共享步骤和预览，才能读取分叉前的归档。回读继承的 `official:<id>` 还需核对已完成的检查点与原始摘要回执。分叉后父会话新增的结果仅供父会话使用。

- [请求诊断](docs/zh-CN/live-compact-doctor.md) · [用量统计](docs/zh-CN/live-compact-stats.md) · [压缩模式](docs/zh-CN/live-compact-mode.md)
- [会话命令](docs/zh-CN/live-compact.md)
- [MCP 回读与阶段折叠](docs/zh-CN/live-compact-protocol.md)

## 版本说明

- [v1.4.4](docs/releases/v1.4.4.zh-CN.md) · macOS Bridge、多轮阶段折叠、重试提示与托管路由计费
- [v1.4.1](docs/releases/v1.4.1.zh-CN.md) · 阶段折叠的净收益、子代理状态与缓存读数
- [v1.4.0](docs/releases/v1.4.0.zh-CN.md) · 阶段折叠、计费模式、表格预览与切换模型后的历史重放
- [v1.3.4](docs/releases/v1.3.4.zh-CN.md) · 阶段折叠间隔、摘要预算与首步缓存统计
- [v1.3.3](docs/releases/v1.3.3.zh-CN.md) · 上下文预算、原生压缩计数与分叉回读
- [v1.3.2](docs/releases/v1.3.2.zh-CN.md) · 上游调度、阶段折叠与历史回放
- [v1.3.1](docs/releases/v1.3.1.zh-CN.md) · 会话控制、缓存保护与回读
- [v1.3.0](docs/releases/v1.3.0.zh-CN.md) · 会话策略、进度接续与 Bridge 更新
- [v1.2.4](docs/releases/v1.2.4.zh-CN.md) · Windows 请求路由与分叉回读

## 构建与验证

```sh
npm ci
npm run typecheck
npm run build
npm test
agy plugin validate --strict .
```

严格校验器会在当前终端的 `PATH` 中查找 `agy-node`。在已安装桌面应用的 Mac 上，可运行 `PATH="$HOME/Library/Application Support/Antigravity/bin:$PATH" agy plugin validate --strict .`。

[来源清单](src/upstream/source.json) 把 40 个 JavaScript 模块固定到上游提交 [d746c78](https://github.com/Tranquillitatis-Lab/dsh-live-compact/tree/d746c7832cc1dbfbee30de8cde146fc4d8575c38)。构建时会核对各模块的 Git 对象编号、计量器的 SHA-256 摘要和三份清单中的版本号。[规划脚本](scripts/planner.mjs) 接入上游原始选段和调度方法。AGY 为上游模块提供[工具注册](src/host/dsh-tools.ts)、[会话历史](src/host/dsh-history.ts)和[归档存储](src/host/vault-storage.ts)接口。

将 `SPINE_UPSTREAM_REF_DIR` 指向已安装依赖的 DSH Live Compact v1.4.4 源码目录，可一并运行上游摘要与压力测试。执行 `node scripts/verify-meter.mjs` 可对照词元计量和小切决策。参考版本与实测范围见[验收记录](docs/BEHAVIOR-ACCEPTANCE.zh-CN.md)。

## 许可

Merkyor 的 DSH Live Compact 和 Antigravity 适配器采用 [MIT 许可](LICENSE)。Xiangjin Xie 的 Penro Loop 采用 [Apache 2.0 许可](LICENSE-PENRO)。DeepSeek 词元计量器另附 [MIT 许可](src/upstream/token-meter/LICENSE)。完整署名见[版权声明](NOTICE)。
