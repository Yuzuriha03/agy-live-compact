# 用量统计

[English](../../skills/live-compact-stats/SKILL.md) · [安装说明](../../README.zh-CN.md) · [配置与恢复](../RISKS-AND-MODE-BOUNDARIES.zh-CN.md)

使用 `run_command` 从已安装的插件目录运行以下命令。全局安装默认位于 `~/.gemini/config/plugins/agy-live-compact`。追加 `--json` 可取得结构化结果。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli stats
```

在 macOS 上运行 `./bin/agy-runtime cli stats`，优先使用桌面应用自带的 `agy-node`。

分别报告 L1 入站归档、L2 本地小切、L3 阶段折叠及 Shadow 存储用量。通过 `cli stats --review` 查看各批次的节省量和重写量。分别列出预计节省的词元数、磁盘占用字节数和供应商上报的缓存用量。
