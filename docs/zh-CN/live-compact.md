# 会话命令

[English](../../skills/live-compact/SKILL.md) · [安装说明](../../README.zh-CN.md) · [配置与恢复](../RISKS-AND-MODE-BOUNDARIES.zh-CN.md)

使用本次调用的钩子返回状态。用用户的语言分行报告本会话是否启用、是否暂停、压缩策略和所需统计。会话已启用且未暂停时才执行压缩。暂停或禁用期间仍可回读归档。

| 命令 | 作用 |
| --- | --- |
| `/live-compact status` | 查看用量、上下文窗口、各层预计节省、预估节省费用及缓存命中率。缺少的读数标为未知。 |
| `/live-compact disable` | 禁用本会话的压缩，保留暂停状态。 |
| `/live-compact enable` | 启用本会话的压缩，保留暂停状态。 |
| `/live-compact preset inherit` | 恢复跟随设置，今后全局设置的变更也会生效。 |
| `/live-compact freeze` | 暂停压缩。 |
| `/live-compact unfreeze` | 解除暂停，已启用时恢复压缩。 |
| `/live-compact preset latest` | 使用自动调节，`vnext` 是别名。 |
| `/live-compact preset paper-v1` | 使用论文基准。 |
| `/live-compact preset experimental` | 启用实验功能，允许纠正和显式改写摘要。 |

宿主没有返回钩子结果时，只能对已核实的当前会话执行用户明确要求的命令。将 `<entry>` 换成 `~/.gemini/config/plugins/agy-live-compact/dist/agy-live-compact.mjs`。编号未知时，请用户在「Live Compact」选择会话。不得根据更新时间猜测目标。

```text
node --no-warnings <entry> cli session <conversation-id> <command> --json
```

在 macOS 上可进入已安装的插件目录运行 `./bin/agy-runtime cli session <conversation-id> <command> --json`，使用 `agy-node`。
