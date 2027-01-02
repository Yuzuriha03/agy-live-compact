# 压缩模式

[English](../../skills/live-compact-mode/SKILL.md) · [安装说明](../../README.zh-CN.md) · [配置与恢复](../RISKS-AND-MODE-BOUNDARIES.zh-CN.md)

在已安装的插件目录使用 `run_command` 查看模式。全局安装默认位于 `~/.gemini/config/plugins/agy-live-compact`。切换时，在 `cli mode` 后添加用户指定的模式标识。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli mode
```

| 模式 | 入站归档 `ingressOffload` | 本地小切 `localCut` | 阶段折叠 `stageFold` |
| --- | --- | --- | --- |
| 三层融合（`fusion`，默认） | `true` | `true` | `true` |
| 原生 Penro Loop 模式（`penro`） | `true` | `false` | `true` |
| 经典模式（`classic`） | `false` | `true` | `false` |

表中为全局默认值。使用 `cli mode --json` 核对各层的显式设置。本地小切和阶段替换需要模型请求经过 Bridge。

在 macOS 上运行 `./bin/agy-runtime cli mode`，优先使用桌面应用自带的 `agy-node`。

在 macOS、Windows 或 Linux 上全局安装后，用户通过「Live Compact」中的「Bridge」开关控制路由。模式选择独立生效。关闭 Bridge 时仍可通过钩子归档、通过 MCP 回读。

## 会话策略

在已选择的会话中使用 `/live-compact status`、`freeze`、`unfreeze` 或 `preset`。策略包括自动调节（`latest` 或 `vnext`）、论文基准（`paper-v1`）和实验功能（`experimental`）。在「Live Compact」明确选择会话，不得按最后更新时间猜测目标。

`enable` 和 `disable` 保留暂停状态。`preset inherit` 可恢复跟随设置。高级设置还包括会话控制。

高级设置包括入站归档与阶段折叠、小切限制与冷却、大压缩与重试。`maxOverflowRetries` 只接受 0 或 1。模型选择和通用重试由 AGY 管理。

```text
node --no-warnings <plugin-entry> cli session <id> [status|enable|disable|freeze|unfreeze|preset latest|vnext|paper-v1|experimental|inherit] --json
```

仅在钩子返回状态，或命令成功且结果中的 `sessionId` 与目标一致时，才确认操作成功。暂停期间仍可回读归档和执行 AGY 原生压缩。
