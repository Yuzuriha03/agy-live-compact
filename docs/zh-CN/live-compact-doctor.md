# 诊断 Live Compact

[English](../../skills/live-compact-doctor/SKILL.md) · [安装说明](../../README.zh-CN.md) · [配置与恢复](../RISKS-AND-MODE-BOUNDARIES.zh-CN.md)

在目标 AGY 会话的已安装插件目录中使用 `run_command`。全局安装默认位于 `~/.gemini/config/plugins/agy-live-compact`。分别核对存储、SQLite FTS5、WSL 文件系统兼容性、权限、GB18030 解码和请求路由。即使退出码为零，也要列出警告和失败项。

```sh
node --no-warnings ./dist/agy-live-compact.mjs cli doctor
node --no-warnings ./dist/agy-live-compact.mjs cli bridge status --json
```

## 确定监听实例

常规诊断只读。另开的终端可能连接到其他监听实例。`bridge.alive` 表示监听可用。`proxyRoute` 表示上次路由或空闲状态。按 `owner` 区分 MCP（`mcp`）、已启动的客户端（`client`）、旧版安装（`daemon`）或未知来源。

在同一轮开始前和回复结束后分别取样。核对 `owner`、`port`、`pid` 和 `instance`。任一字段改变或计数回落时重新取基线，并考虑并发会话。逐项报告计数，缺失值标为未知。

同时核对 `workerStartedAt`。即使复用进程和实例，重启工作进程后计数也会清零。缺少这个字段时，应说明两次取样间可能发生过重启。

| 计数 | 含义 |
| --- | --- |
| `receivedRequests` | 收到的业务请求，不含健康检查、统计及内部关闭请求。 |
| `receivedGenerations` | 识别出的生成请求，包括上传前中断或被拒绝的请求。 |
| `generationRequests` | 已完成的上游上传。重试另计一次发送。 |
| `successfulGenerations` | 完整写回客户端的 2xx 响应。 |
| `shortenedGenerations` | 改写后 JSON 正文占用更少 UTF-8 字节的成功请求。 |

入站次数未增长表示该工作进程在取样期间未收到符合条件的请求。仅 `receivedRequests` 增长时，说明没有识别出生成请求。生成请求已到达而上传次数未增长时，检查 `activeRequests`、客户端取消、路由选择及代理或上游连接错误。只凭上传为零无法判断请求是否到达。

发送增长、成功未增长时，排查仍在传输、中断或失败的响应。成功增长、缩短未增长时，用 `cli stats --review` 核对是否满足小切条件。词元和缓存用量以模型上报的数据为准。钩子归档与 MCP 回读可独立工作。`appliedToHost: false` 表示折叠仅生成了本地目录。

## 实例没有流量时

普通启动测试中，命令行、桌面应用和开发环境都能回答问题，但监听实例记录的已完成上传为零。显式路由对照使用独立端点。不能仅凭计数为零判定安装失败。

插件缺失时使用 AGY 插件管理界面或 `agy plugin install https://github.com/Yuzuriha03/agy-live-compact`。已停用时使用 `agy plugin enable agy-live-compact`。启用后打开新会话。不能仅凭零流量推断安装故障。

仅在用户明确要求恢复旧版持久路由和启动设置时使用 `cli teardown`。在旧版托管环境之外使用原归档目录，随后完全重启受影响的后台进程和终端。
