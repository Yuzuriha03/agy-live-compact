# 诊断 Live Compact

[English](../../skills/live-compact-doctor/SKILL.md) · [安装说明](../../README.zh-CN.md) · [配置与恢复](../RISKS-AND-MODE-BOUNDARIES.zh-CN.md)

在目标 AGY 会话的已安装插件目录中使用 `run_command`。全局安装默认位于 `~/.gemini/config/plugins/agy-live-compact`。分别核对存储、SQLite FTS5、WSL 文件系统兼容性、权限、GB18030 解码和请求路由。即使退出码为零，也要列出警告和失败项。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
```

若 `spine_bridge_and_wiring` 显示 `Bridge not yet configured/running`，从同一入口运行一次 `cli setup`，配置 `CLOUD_CODE_URL` 和 `jetski.cloudCodeUrl` 并启动本地 Bridge 服务。
