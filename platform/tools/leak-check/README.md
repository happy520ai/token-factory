# leak-check 网关内置工具

从 [garinasset/leak-check](https://github.com/garinasset/leak-check) 3.0.0 移植的本地隐私自查工具，上游版本固定为 `7e3a113b9cf616b142ad5236c547c2c9a9246607`。保留 MIT 许可，见 [LICENSE](LICENSE)。上游 FastAPI 的 OpenAPI 元数据标注 CC BY 4.0，但仓库 LICENSE 与 README 均为 MIT；本移植按仓库 LICENSE 保留版权声明。

## 内置功能

- 控制台「工具 → 泄漏自查」，原生 Fastify 接口，不跳转外站、不依赖 Python 或额外常驻服务。
- 自动识别手机号、邮箱、身份证号、QQ 号；精确匹配，不提供姓名搜索或批量查询。
- 与上游一致的最多两层关联查询、13 个聚合字段和字段级脱敏；每次最多返回 64 条关联记录。仅对本人或已获授权的身份信息使用。
- 兼容上游 `person` / `source` SQLite 表及隐式、显式 `rowid`。
- 数据库只读打开；不自动创建空库、不更改用户数据库、不附带或下载任何泄漏数据。
- 不调用上游公共服务、不保存查询记录、原始输入不写入网关用量与日志，响应禁止缓存。

## 配置

设置服务端环境变量后重启网关：

```text
CODING_HUB_LEAK_CHECK_DB=/absolute/path/to/authorized/leak-check.db
```

Windows 路径同样支持，例如 `D:\\private-data\\leak-check.db`。未设置时在 `<PLATFORM_DATA_DIR>/leak-check/leak-check.db` 查找。数据库应只对运行服务的账号可读，**不要放入 Git、UI 静态目录、公开下载目录或打包分发目录**。

仓库不提供数据源。必须自行提供合法取得、获授权处理且兼容上述表结构的数据库。[schema.sql](schema.sql) 给出空表结构与查询索引，只可在新建的授权数据库上自行初始化；网关不会执行此文件或为现有数据库添加索引。

未配置数据源时状态为 `unconfigured`；文件不存在、损坏或表结构不符时返回错误，均不会当作「无泄漏」。未命中只表示当前本地库未发现记录，不能证明信息从未泄漏。

## 管理面 API

需要管理员 Token 或已登录的同源管理员 Cookie：

- `GET /api/leak-check/status`：状态、隐私约束、访问开关及查询限制。
- `POST /api/leak-check/query`：结构化脱敏结果与命中条数、截断标志。

请求体（所有查询接口都必须逐次声明授权）：

```json
{"q":"someone@example.invalid","authorized":true}
```

`type` 可省略，始终以服务端识别结果为准。原始查询值只放 POST 请求体，禁止放入 URL。

## 客户端网关 API

为避免现有的普通模型客户端 Token 自动获得隐私数据库访问能力，**网关侧默认关闭**。管理员确认所有现有网关 Token 的持有者均获授权后，可显式设置：

```text
CODING_HUB_LEAK_CHECK_GATEWAY=1
```

开启后以下接口仅接受有效的网关 Bearer Token 或 `x-api-key`，不接受管理面会话 Cookie：

- `GET /gw/leak-check/status`
- `POST /gw/leak-check/query`：同管理面结构化结果。
- `POST /gw/leak-check/dig/masking`：兼容上游 13 字段脱敏响应；`x-leak-check-records`、`x-leak-check-truncated` 响应头给出条数与截断状态。

```sh
curl "$HUB/gw/leak-check/query" \
  -H "Authorization: Bearer $HUB_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"q":"someone@example.invalid","authorized":true}'
```

不要直接把该工具开放到公网或交给不受信任的模型自动探测身份。反向代理与外部观测系统也应禁用这些路径的请求体/响应体采集。

## 与上游的加固差异

- 上游会在异常命中时打印查询值；此移植不记录输入或结果，也不返回底层 SQL/路径错误。
- 上游清洗会破坏带连字符的邮箱；此处保留邮箱原值。身份证统一大写并兼容大小写存储。
- 上游查询后才检查 64 条限制；此处 SQL 每批最多读 65 条，聚合硬上限 64 条。
- 每个凭据每分钟最多 30 次查询；最多 4 个并发只读 worker；单次最长 10 秒，超时终止线程，不阻塞其他网关请求。2 KB 请求体上限。
- 来源标签保持上游原样（最多 256 字符），其他字段脱敏；不提供未脱敏接口、导出、抓取或数据导入功能。
- 独立 worker 内存预算 64 MB（V8 堆）；SQLite 缓存 8 MB，关闭 mmap；建议为四个精确查询字段建立索引。错误码 503/504 是未完成查询，不能视为未命中。

## 验证

在 `platform/` 运行：

```sh
node --import tsx --test apps/server/test/leak-check*.test.ts
npm --workspace @coding-hub/ui test
npm --workspace @coding-hub/server run build
npm run build:ui
npm run build:server
```

测试仅使用临时合成数据库，无网络请求或真实个人数据。
