# Linkup MCP（本机密钥轮换）

为 ZCode 提供 `linkup_search`、`linkup_fetch` 和 `linkup_pool_status`。搜索与网页提取共用一个密钥池；不默认提供成本较高的 Research 工具。

## 安装与验收

在 `platform` 目录执行：

```sh
npm ci
npm --prefix tools/linkup-mcp ci
npm run test:linkup
npm --prefix tools/linkup-mcp run verify
```

`verify` 读取本机 `~/.zcode/cli/config.json` 的 `mcp.servers.linkup`，实际启动 stdio MCP，检查工具列表与本地池状态，不请求 Linkup。显式使用 `npm --prefix tools/linkup-mcp run verify -- --live` 才会分别执行一次真实搜索和网页提取，可能计费；它不会逐把验证所有密钥。

## 密钥存储

- 默认位置：`~/.zcode/secrets/linkup/`，可用 `LINKUP_KEY_DIR` 指定绝对路径。
- `keys.enc` 使用平台已有的 AES-256-GCM `SecretBox` 加密；`master.key` 是此独立密钥库的本机主密钥，不使用 `PLATFORM_MASTER_KEY`。
- 两份文件都必须保留，并限制为当前账户和 SYSTEM 可访问。Windows 文件 ACL 应使用有效的显式权限，不能只保留目录的继承标志；权限变更后先执行不计费的 `verify`。
- `node tools/linkup-mcp/import-keys.mjs` 从标准输入接收 JSON 数组或空白分隔的 keys，校验、去重后追加导入，只输出数量；不接受命令行参数。
- 不把真实密钥放进仓库、MCP 配置、README 或测试。工具状态只返回不可逆摘要和计数。

## 运行规则

每次请求轮流选择一把当前未冷却的 key，并发调用也会先推进游标。401/402/403、429 和服务端 5xx 响应会使该 key 冷却，并在当前请求中最多尝试池里的每把 key 一次；429 尊重 `Retry-After`。400 等参数错误不切换 key。

网络异常、超时、取消和成功响应解析失败不自动重发：这类情况无法确定上游是否已计费。所有 key 冷却时立即返回错误，不等待、不循环重试。

计数、游标与冷却只属于当前 MCP 进程，重启后重置；密钥持久保存。`linkup_pool_status` 不联网、不查余额，也不代表逐把验活。`maxChars` 控制返回长度，超长结果以带 `truncated` 标志的 JSON 预览返回。

stdio 进程的标准输出只用于 MCP 协议，启动错误写入标准错误并隐藏密钥。ZCode 配置使用规范的 `type`、`command`、`args`、`cwd`、`env` 字段；加载器、入口与密钥库推荐使用绝对路径，避免工作目录变化导致启动失败。
