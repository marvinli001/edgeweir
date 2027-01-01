# 架构

控制台仓库的组件、进程、端口、数据流、数据模型与信任边界。

## 组件

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| 控制台 | `apps/console` | Web UI、UI 接口 `/rpc`、开放 API `/api/v1`、节点通道、pg-boss worker；一个镜像、一个 Node.js 进程 |
| `edgeweir-certd` | `helpers/certd` | Go 编写的 ACME 与 DNS helper，随控制台镜像发布；worker 以子进程调用，经 stdin/stdout 交换 JSON，凭据不进入进程参数 |
| PostgreSQL 18 | 外部服务 | 唯一必需的依赖：业务数据、迁移记录（schema `drizzle`）、pg-boss 队列（schema `pgboss`）、LISTEN/NOTIFY |
| ClickHouse | Compose profile `analytics` | 可选；`EDGEWEIR_ANALYTICS=clickhouse` 时保存访问日志与分钟统计副本 |
| 节点 | [edgeweir-node](https://github.com/marvinli001/edgeweir-node) | Go agent 与 OpenResty 数据面；经节点通道拉取配置与任务，上报状态、主机指标、统计与日志 |
| 区域探针 | [edgeweir-node](https://github.com/marvinli001/edgeweir-node)（`probe` 模式） | 不运行 OpenResty；从所在区域探测节点的调度地址，经节点通道的 `ProbeService` 上报 |

```text
控制台（ROLE=app|worker|all）
├── :3000  HTTP ◀── 浏览器、API 调用方
│          /node-channel（WebSocket，默认关闭）──▶ 回环连接 :8443
├── :8443  Connect-RPC（TLS + mTLS）◀── edgeweir-node agent ── OpenResty ──▶ 源站
│                                    ◀── edgeweir-node probe（区域探针）──▶ 节点的监听端口
├── SQL、LISTEN/NOTIFY ──▶ PostgreSQL 18
├── HTTP（可选）──▶ ClickHouse
└── 子进程 stdin/stdout ──▶ edgeweir-certd ──▶ ACME CA、DNS 服务商 API
```

控制台与节点之间唯一的契约是 `proto/` 中的 `edgeweir.node.v1`（当前 tag `proto/v0.29.0`）。开源核心与商业产品的边界见 [LICENSING.md](LICENSING.md)。

## 仓库布局

| 路径 | 内容 |
| --- | --- |
| `apps/console/src/server` | 服务端：`app.ts`（HTTP 路由）、`bootstrap.ts`（启动顺序）、`main.ts`（生产入口）、`dev.ts`（开发入口，同一进程内嵌 Vite 中间件）、`rpc/`（oRPC 路由与守卫）、`node-channel/`（节点通道）、`pki/`（内部 CA）、`services/`（领域服务）、`jobs/worker.ts`（pg-boss 队列）、`lib/`（环境变量、认证、信封加密、客户端 IP、日志）、`install/install.sh`（节点安装脚本）、`downloads.ts`（发布物镜像） |
| `apps/console/src/web` | React 19 SPA：TanStack Router 文件路由（`routes/`）、TanStack Query、shadcn 组件（`components/ui`）、appica 封装（`components/appica/`）；Paraglide 消息在 `apps/console/messages/{zh-CN,en}.json`，编译到 `src/web/paraglide` |
| `apps/console/test` | Vitest：`server/`（数据库为进程内 PGlite）、`web/`（i18n、界面规则、preset、主题） |
| `apps/console/e2e` | Playwright 用例，由 `scripts/e2e.sh` 调用 |
| `packages/contract` | oRPC 契约与 zod schema、错误码（`errors.ts`）、节点错误码（`node-errors.ts`）、源站地址规则（`addresses.ts`）；UI、服务端与 OpenAPI 共用 |
| `packages/db` | Drizzle schema（`src/schema/`）与纯 SQL 迁移（`migrations/`） |
| `packages/config-compiler` | 把网站、规则、IP 名单、证书引用与平台策略编译为 NodeConfig IR；规范排序、内容哈希、diff |
| `packages/rule-engine` | 规则表达式的字段、阶段、函数、解析（条件、值表达式、缓存规则条件）、名单引用绑定与参考求值 |
| `packages/proto` | 由 `proto/` 生成的 TypeScript（protoc-gen-es），不手改 |
| `proto/` | buf 模块 `edgeweir/node/v1/{node,config,probe}.proto`；edgeweir-node 从 `proto/vX.Y.Z` tag 生成 Go 代码 |
| `helpers/certd` | `edgeweir-certd` 源码 |
| `helpers/http3probe` | CI 使用的 HTTP/3 探测程序 |
| `Dockerfile`、`docker/` | 镜像构建、容器健康检查脚本、端到端测试夹具 |
| `compose*.yml`、`deploy.sh` | `compose.yml`（生产）、`compose.baota.yml` 与 `compose.baota-host.yml`（宝塔 / aaPanel）、`compose.dev.yml`（开发数据库）、`compose.e2e.yml`（端到端）；`deploy.sh` 为宝塔 / aaPanel 安装与升级脚本 |
| `scripts/` | `e2e.sh`（端到端测试）、`image-version.sh`（滚动版本号）、`bench.sh`（缓存命中、持有通行凭证与挑战页的性能基线） |
| `docs/` | `deploy/`（部署）、`guide/`（功能说明）、`reference/`（参考） |

## 进程与角色

`ROLE` 决定一个进程运行的部分。所有角色使用同一镜像与同一数据库；部署形态与扩展见 [部署概览](docs/deploy/README.md)，全部变量见 [环境变量](docs/reference/environment.md)。

| `ROLE` | 运行内容 |
| --- | --- |
| `app` | HTTP 服务、节点通道、setup token、LISTEN/NOTIFY 订阅 |
| `worker` | pg-boss 队列与定时任务 |
| `all`（默认） | `app` 与 `worker` 的全部内容 |

### 启动顺序

1. 解析并校验环境变量（`lib/env.ts`）；无效时列出变量名并退出。
2. 等待 PostgreSQL 可连接，最长 60 秒。
3. 在专用连接上持 advisory lock 执行未应用的迁移；多个实例同时启动时串行执行。
4. 确认内部 CA 私钥信封由 `EDGEWEIR_MASTER_KEY` 或 `EDGEWEIR_MASTER_KEY_PREVIOUS` 加密，否则拒绝启动。确定会话 secret（`BETTER_AUTH_SECRET`，或由主密钥派生；轮换主密钥后为入库的原值），与数据库中的 HMAC 校验值比对：派生值与数据库此前使用的 secret 不一致时拒绝启动；显式设置的新值被接受并记录警告（[SECURITY.md](SECURITY.md#会话-secret)）。
5. 把旧版本写入的 v1 信封重新加密为 v2；设置了 `EDGEWEIR_MASTER_KEY_PREVIOUS` 时，把它加密的全部信封改用当前主密钥加密，并在日志中记录仍使用它的数量（`services/envelope-rotation.ts`）。
6. 加载内部 CA；数据库中没有时生成。
7. `app`、`all`：未初始化时生成或读取 setup token 并写入日志；开始 LISTEN；由内部 CA 签发节点通道服务端证书并开始监听。
8. `worker`、`all`：启动 pg-boss，创建队列，注册定时任务。
9. `app`、`all`：HTTP 服务开始监听。

收到 `SIGTERM` 或 `SIGINT` 时，同时停止 HTTP 与节点通道监听、结束节点的配置监视流并停止 pg-boss：进行中的请求最多再处理 3 秒，pg-boss 最多等待 5 秒完成当前任务，随后关闭数据库连接池。整个过程超过 8 秒时进程以 1 退出。

## 端口与路由

| 端口 | 变量 | 协议 | 约束 |
| --- | --- | --- | --- |
| 3000 | `HOST`、`PORT` | HTTP；`/node-channel` 为节点通道的 WebSocket 入口 | 可置于反向代理后；代理地址写入 `EDGEWEIR_TRUSTED_PROXIES` |
| 8443 | `NODE_API_HOST`（默认同 `HOST`）、`NODE_API_PORT` | HTTPS，TLS 1.2 及以上，HTTP/2 与 HTTP/1.1 | 直接暴露或四层透传；代理终结 TLS 会使节点 mTLS 失败 |

反向代理与四层透传配置见 [端口、反向代理与可信代理](docs/deploy/networking.md)。

### HTTP 路由

| 路径 | 处理 | 凭据 |
| --- | --- | --- |
| `/healthz` | 返回 `{"status":"ok","version":…}` | 无 |
| `/api/auth/*` | better-auth，只放行白名单端点 | 见 [认证与授权](#认证与授权) |
| `/rpc/*` | oRPC，UI 专用 | 会话 cookie + `x-csrf-token` |
| `/api/v1/openapi.json` | OpenAPI 文档 | 无 |
| `/api/v1/*` | 与 `/rpc` 同一份路由的 OpenAPI 处理器 | `x-api-key` |
| `/install.sh` | 节点安装脚本，其中的控制台地址替换为 `EDGEWEIR_PUBLIC_URL`；`cache-control: no-store` | 无 |
| `/downloads/*` | 节点发布物镜像（`EDGEWEIR_DOWNLOADS_DIR`），GET 与 HEAD | 无 |
| `/assets/*` | SPA 静态资源，`max-age=31536000, immutable` | 无 |
| 其他路径 | SPA 静态文件；未命中时返回 `index.html` | 无 |

`/api`、`/rpc`、`/downloads` 下没有匹配的请求，以及 `/install.sh`、`/healthz` 的其他方法，返回 404 JSON，不回退到 SPA。所有响应带安全头，CSP 为 `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`。

### 界面区域

| 区域 | 路径 | 访问者 |
| --- | --- | --- |
| 入口 | `/`（按状态跳转到 `/setup`、`/overview` 或 `/login`）、`/setup`、`/login` | 所有人 |
| 控制台 | 网站：`/overview`、`/sites`（含 L4 应用 `/l4`）、`/certificates`、`/purge`；访问控制：`/rules`、`/ip-lists`（含封禁 `/bans`）、`/protection`；基础设施：`/clusters`（含区域视图 `?view=regions`）、`/dns`；系统：`/alerts`、`/audit`、`/system`（页签：通用、监控 `?tab=probes`、服务账号 `?tab=service-accounts`）；账户（用户菜单）：`/security`、`/settings`；`/regions`、`/service-accounts` 重定向到新位置 | 登录的运营者 |

## 认证与授权

| 入口 | 凭据 | 规则 |
| --- | --- | --- |
| `/api/auth/*` | 邮箱与密码、TOTP、备用码、passkey | 只放行 `lib/auth.ts` 中 `AUTH_HTTP_ROUTES` 列出的方法与路径（会话、登录、登出、改密码、两步验证、passkey），其余 404；请求中的 `x-api-key` 被丢弃；关闭公开注册，唯一的账号由初始化向导创建；密码至少 12 位 |
| `/rpc/*` | 会话 cookie + `x-csrf-token` | 请求中的 `x-api-key` 被丢弃 |
| `/api/v1/*` | `x-api-key`（AccessKey 或服务账号 key） | cookie 被丢弃；AccessKey 以账号本人身份执行，受权限范围与仅会话操作的限制；只读 AccessKey 只能调用 GET 过程与 `rules.validate`；服务账号只能调用 `serviceAccountProcedures` 列出且 scope 允许的过程 |
| `:8443` | 客户端证书 | 见 [节点通道](#节点通道) |
| `/node-channel` | WebSocket 握手不认证；其中的节点通道 TLS 与 `:8443` 相同 | 默认 404；带 `Origin` 头时 403，见 [节点通道](#节点通道) |

端点、OpenAPI 文档与 AccessKey 的细节见 [API 与端点](docs/reference/api.md)。控制台只有一个运营者账号，不分组织与角色：除 `system.status`、`system.setup` 外，所有过程都经 `rpc/base.ts` 的 `authed`（有效会话、启用中的 AccessKey 或服务账号 key）。

API 密钥查询从 PostgreSQL 同时读取当前来源策略，校验通过后才记录使用或访问幂等记录。仅管理会话可编辑策略。事务锁定凭据、核对版本、为受限摘要加 `ip1:` 前缀阻止旧程序命中，并写审计。

客户端 IP（审计日志、登录限速）取 TCP 对端地址；`X-Forwarded-For` 与 `X-Real-IP` 只在对端属于 `EDGEWEIR_TRUSTED_PROXIES` 时采用（`resolveClientIp`）。认证接口的限速计数存在 `rate_limit` 表，多实例共享。经 better-auth 完成的登录与账号变更由 `lib/auth-audit.ts` 的钩子写审计。

账号找回没有 HTTP 入口，只在服务器上进行：`dist/server/recover.js`（`services/recovery.ts`）读取控制台的环境变量，在一个事务中重置密码（better-auth 的 `password.hash`）、停用两步验证、删除账号的会话与进行中的两步验证登录，并写入审计 `account.recover`（[命令行](docs/reference/cli.md#找回账户)）。

## 配置发布

改变节点配置的操作在一个事务内完成：

1. 写业务表（网站、域名、源站、缓存规则、规则、IP 名单、L4 应用、证书、ACME HTTP-01 响应、源站允许清单、全站清除缓存的代际号）。
2. `publishRevision()` 对集群加 advisory lock，读取该集群启用的网站与 L4 应用、全局规则、全部 IP 名单、源站允许清单、证书引用与未过期的 HTTP-01 响应，`compileNodeConfig()` 生成规范化的 NodeConfig IR。
3. 计算 `content_hash`：`revision` 与 `content_hash` 置空后二进制编码的 SHA-256。与上一版相同则不产生新 revision。
4. 新 revision 号为「库中最新 revision」与「本集群节点经验证的最高已应用 revision」中较大者加一；数据库从备份恢复后 revision 不回退。
5. 写入 `config_revision`，同一事务内 `pg_notify('edgeweir_config', …)`，再写审计。
6. 提交后，每个 `app` 实例经 LISTEN 收到通知，推给该集群节点的 `WatchConfig` 流。
7. 节点调用 `GetConfig(base_revision=已应用 revision)` 取得 diff 或快照与 revision 回执，校验哈希，落盘为 last-known-good，应用到 OpenResty，以 `ReportStatus` 回报。
8. 控制台在 `node_config_status` 记录每个节点已应用的 revision 与心跳；45 秒内有心跳即为在线。

| 约束 | 值 |
| --- | --- |
| 每个集群的启用网站 | 最多 512 个（`MAX_SITES_PER_CLUSTER`），超出返回 `CLUSTER_SITE_LIMIT` |
| 每个集群的 L4 应用 | 最多 256 个（`MAX_L4_APPS_PER_CLUSTER`），超出返回 `L4_APP_LIMIT` |
| 新增节点能力 | 发布需要活动节点尚不支持的能力时，服务账号与后台任务的发布返回 `NODE_CAPABILITY_REQUIRED`，运营者本人（会话或 AccessKey）可以发布；`GetConfig` 对缺少所需能力的节点返回 `FailedPrecondition` |
| revision 保留 | 每个集群保留最新 200 个，每小时清理 |
| 回滚 | 以旧 revision 的 IR 发布新 revision，源站允许清单取当前值，审计动作 `cluster.rollback` |

revision 原因是代码（`revision_reason_<code>`），定义在 `packages/contract/src/errors.ts`。规则语言见 [规则](docs/guide/rules.md)。

## 节点任务

URL、目录、Host、Cache-Tag、整站刷新与 URL、站点地图预热不产生 revision，以类型化任务下发：

1. `cacheTasks.create` 写入 `cache_task`，为每个启用节点写入 `cache_task_node`（停用节点记为跳过），`pg_notify('edgeweir_tasks', …)`。
2. `WatchConfig` 流发出 `WATCH_EVENT_TASKS`。
3. 节点以 `PullTasks` 拉取，以 `ReportTaskResult` 回报结果。
4. 交出 5 分钟后没有结果的任务再次交出；7 天未完成记为失败。节点重新连接时，控制台为其错过的清缓存按网站补发整站刷新。

网站开启 PURGE 方法时，节点把带密钥的 `PURGE` 请求经 agent 校验后以 `SubmitPurge` 交给控制台，控制台按第 1 步为集群创建 URL 刷新任务。

URL、目录、Host 与预热任务的主机按节点的域名优先级解析到网站（`resolveHosts`）：刷新交给每个服务该主机的集群各自的网站（多刷无害）；预热与站点地图预热让节点回源，只交给一个集群：在全部集群的网站（含已停用的）中按同一优先级选出的网站所在的集群，其中交给节点路由该主机的网站（没有已启用的则 `SITE_DISABLED`）；别的集群的宽泛后缀或正则不会让它的节点去取另一个网站的源站，网站停用时也不会。Host 与 Cache-Tag 刷新需要节点能力 `purge-tag-v1`，移动端与站点地图预热需要 `prefetch-v2`；任务实际下发的集群有活动节点缺少能力时，控制台拒绝创建任务（`NODE_CAPABILITY_REQUIRED`）。节点用刷新标记的时间点与缓存对象的 `Cache-Tag` 索引计算缓存键，被刷新的对象（包括过期内容）不再被查找；站点地图由节点经本机边缘层取回。行为说明见 [源站与缓存](docs/guide/origins-and-cache.md#刷新与预热)。

节点升级同样经 `PullTasks` 下发：升级任务先在一个节点组试运行，健康观察通过后推进，其余节点每批最多四分之一，每个任务下发后 30 分钟内须完成。节点拉取任务时先不加锁检查有没有自己的升级任务，有才取集群的升级锁。行为说明见 [节点升级](docs/guide/node-upgrades.md)。

## 动态封禁

IP 封禁（`ip_ban`）不产生 revision，也不经配置金丝雀，经节点通道单独下发：

1. 每次写入（新建、再次封禁、解封、自动封禁的写入与超额移除）在同一个事务级 advisory lock 下取 `nextval('ip_ban_seq')` 作为该行的 `seq`，提交顺序与序号顺序一致；同一事务内 `pg_notify('edgeweir_bans', …)`（载荷为受影响的集群，平台封禁为全部）。手动操作写审计 `ban.create`、`ban.update`、`ban.delete`。
2. 具备 `bans-v1` 的节点在 `WatchConfig` 流建立时与每次通知后收到 `WATCH_EVENT_BANS`（`ban_sequence` 为序列当前值）。
3. 节点调用 `GetBans(after_sequence)`：从 0 或从大于序列当前值的序号（数据库恢复后）开始时返回快照（`reset`），否则返回之后变化的有效封禁与已解封的 id；到期的封禁不返回，节点按到期时间失效。读取先取同一把锁的共享模式，序列当前值不会越过未提交的写入。每页默认 2000 条、最多 5000 条；`sequence` 为本页最大序号，最后一页为序列当前值。
4. 节点以 `ReportBans` 上报自己产生的自动封禁（每次最多 1000 条），控制台按（节点、网站、地址）合并；以 `ReportStatus.bans` 上报已应用序号、容量与未生效的封禁，保存在 `node.ban_status`。
5. 灰名单条目是 `action` 为 `challenge` 或 `rate_limit` 的 `ip_ban` 行，共用序号、锁、通知与清理，只发给在 `GetBans` 中带 `greylist = true` 的节点（`greylist-v1`）；`Ban.action` 等字段描述动作，节点不把它们写入内核。集群的内核连接数限制（`cluster.connection_limits`）则随 revision 下发（`NodeConfig.connection_limits`），节点以 `BanStatus.connection_limits_active` / `_error` 上报是否生效。

| 限制 | 值 |
| --- | --- |
| 前缀下限 | IPv4 `/16`，IPv6 `/48` |
| 有效期 | 1 分钟到 7 天；到期一小时后由 `maintenance.prune-bans` 删除 |
| 数量 | 平台手动封禁上限（系统设置，默认 10000）；每个集群最多 10000 条自动封禁 |

行为见 [封禁](docs/guide/bans.md)。

## 挑战与 CC 防护

挑战、Under Attack 与分级 CC 由节点在本地执行，控制台负责配置、密钥与事件：

1. 网站的防护（`site_protection`）、全局 Under Attack（系统设置 `protection_settings`）与 CC 模板（`cc_template`）编译进 NodeConfig。只有集群用到挑战（全局 Under Attack、网站 Under Attack、启用的 CC 策略或 `challenge` 规则）时，IR 才带 `challenge_keys`、`platform_protection` 与每个网站的 `protection`，`required_features` 加 `challenge-v1`；只开 JA4 日志的网站单独带 `protection`。规则读取 `tls.ja4`（或按它限速）、网站记录 JA4 时加 `ja4-v1`。其余集群的内容哈希不变。
2. 通行凭证的 HMAC 密钥按集群，每个集群三把（`next`、`current`、`previous`），集群第一次用到挑战时创建。IR 只含密钥 id 与角色（按 id 排序）；节点以 `GetChallengeKeys` 取得 32 字节的密钥，只能取到本集群的。密钥在第一次被取用时生成，以信封加密保存（用途 `challenge_key.secret`，绑定行 id）。
3. `maintenance.rotate-challenge-keys` 每小时检查一次，最新的密钥满一天就轮换：`previous` 删除、`current` 变 `previous`、`next` 变 `current`、新建 `next`；最新 revision 带密钥的集群发布新 revision（原因 `challenge_keys_rotated`），审计 `cluster.challenge_keys_rotate`。
4. 节点以 `ReportSecurityEvents` 上报级别变化、路径升降级与自动封禁（每次最多 500 条），控制台按（节点、事件 id）幂等写入 `security_event`；网站从正常升级时触发告警 `cc_mitigation`，同一网站 15 分钟内最多一次。心跳的 `ReportStatus.security` 保存在 `node.security_state`。`maintenance.prune-security-events` 按保留天数（默认 30 天）删除事件。

| 管理操作 | 审计 |
| --- | --- |
| 修改网站防护 | `site.protection_update`（发布该网站的集群） |
| 全局 Under Attack、事件保留天数 | `system.protection_update`（Under Attack 变化时发布全部集群） |
| CC 模板 | `system.cc_template_update`（发布有网站跟随模板的集群） |

行为见 [挑战与 CC 防护](docs/guide/challenges.md)。

## 压缩与 OWASP CRS

节点以为 Edgeweir 构建的 OpenResty（`edgeweir-openresty`，可选模块 `edgeweir-openresty-modsecurity`）执行压缩与 CRS，按实际构建上报 `brotli-v1`、`zstd-v1`、`modsecurity-v1`。控制台负责设置、能力门槛与命中统计：

1. 网站的 Brotli、Zstandard 设置与 Gzip 一起保存在 `site.tls_settings`，编译进 `TlsOptions`；只有开启的算法带级别、最小长度与类型（类型排序去重），未开启时内容哈希不变。有启用网站开启时 `required_features` 加 `brotli-v1` / `zstd-v1`。
2. 网站的 CRS 设置保存在 `site_waf`；模式不为关闭时编译为 `Site.waf`（排除的规则 id 升序去重），`required_features` 加 `modsecurity-v1`。 分类覆盖按分类键排序写入 `SiteWaf.category_policy`（7），空覆盖省略。目录由 `scripts/waf-catalog.mjs` 校验锁定的 CRS 归档后生成。活动节点须同时支持模块和该版目录，观察另需独立计分能力。
3. 与其他能力相同，引入集群活动节点缺少的能力时，服务账号与后台任务的发布返回 `NODE_CAPABILITY_REQUIRED`，运营者本人可以发布。`sites.features` 按网站给出三项功能能否开启（原因 `nodes`），界面据此禁用开关。回滚按保留的网站重新计算这三项能力。
4. `ReportStats` 的 `waf_rules`（规则 id → 请求数）按节点、网站、分钟最多保留 50 条（节点只上报命中最多的 20 条），与其他分钟统计一起汇总到小时和天，并写入 ClickHouse `minute_stats` 副本；`waf.topRules` 按时间范围汇总。访问日志保存命中的规则 id（最多 16 个，升序）与 `waf_blocked`（PostgreSQL、ClickHouse、CSV）。「记录」动作的规则同样：`MinuteStats.logged_rules`（proto v0.18.0，节点能力 `rule-log-v1`；规则 id → 请求数，只收 UUID）按节点、网站、分钟最多保留 50 条（节点同样只上报 20 条），存为 `logged_rules`，经同样的汇总与 ClickHouse 副本；`rules.topLogged` 按时间范围汇总并关联规则的当前名称（网站自己的规则与全局规则），同时给出网站所在集群里缺少 `rule-log-v1` 的活动节点数。

| 管理操作 | 审计 |
| --- | --- |
| 修改网站 HTTPS 与压缩 | `site.https_update`（发布该网站的集群） |
| 修改网站 CRS | `site.waf_update`（发布该网站的集群，原因 `site_waf_updated`） |

行为见 [HTTPS 与证书](docs/guide/https.md#压缩) 与 [OWASP CRS 托管规则](docs/guide/waf.md)。

## 规则引擎扩展

控制台是表达式语法的唯一权威：`packages/rule-engine` 解析条件与值表达式，`packages/config-compiler` 输出类型化 IR；节点逐项校验 IR 后执行，不接收表达式文本。函数、值表达式、批量重定向、源站组、缓存规则条件与新的规则动作由节点能力 `rules-v2` 标明：

1. 函数调用编码为 `RuleExpression` 的 `call`、`field`、`const` 节点。重定向目标与改写路径的值表达式写入 `RuleAction.target`；`set_query` 按名称排序，`remove_query` 排序去重；`preserve_query` 只在与动作默认值不同时写入。
2. 缓存规则以表达式保存（`cache_rule.expression`，引用的名单记在 `list_ids`）。构建器形状的表达式编译为原来的 `path_prefixes`、`paths`、`extensions`，旧节点照常执行，内容哈希不变；其他表达式编译为 `CacheRuleMatch.condition`。`browser_ttl_seconds` 写入 `CacheRule`。
3. 批量重定向编译为 `Site.bulk_redirects`（按来源排序），源站组写入 `Origin.group`。
4. 配置用到上述任何一项（含 `compression` 阶段与 `config` 动作的新字段）时 `required_features` 加 `rules-v2`；没有用到的配置与之前编码相同。与其他能力相同，服务账号与后台任务的发布引入集群活动节点缺少的 `rules-v2` 时返回 `NODE_CAPABILITY_REQUIRED`，运营者本人可以发布；`sites.features` 的 `rulesV2` 供界面锁定相关控件。

proto `v0.22.0` 的补充由能力 `rules-v3` 标明：Cookie 与查询参数按名取值（`http.request.cookies.<名称>`、`http.request.uri.args.<名称>`，取第一个原始值）、请求与连接的新字段、`http.response.cache_status`、编码与摘要函数、`substring`（整数参数为 `value_type` 为 `number` 的 `const` 节点）、`to_string`（参数可为任何类型）、`wildcard` 与 `strict_wildcard` 比较；请求头与响应头的值表达式复用 `RuleAction.target`，`QueryParam.expression` 计算查询参数值，`RuleAction.append` 追加响应头行；重定向 303；错误页的 `{{time}}`、`{{path}}`。节点只为规则读到这些字段的网站计算它们；算出的报头值超过 4096 字节或含控制字符时跳过该动作（每条规则每节点 60 秒一条 NOTICE，消息只含网站与规则 ID），查询参数值求值失败仍按失败关闭处理。没有用到这些的配置逐字节不变（跨语言内容哈希向量 `content_hash_vector_v0220.json`）。

proto `v0.23.0` 增加三项能力。`edge-ports-v1`：`Listener` 可以是 80 / 443 之外的端口（集群的附加端口），`Site.ports` 列出网站绑定的监听端口（空为全部监听，即旧语义；集群没有附加端口且网站保持 80 / 443 时编译为空），`TlsOptions.redirect_status` / `redirect_port` / `redirect_excluded_domains` 为 HTTPS 跳转选项；节点只在网站绑定的端口上为它渲染 server 块，路由器与 TLS 回调在未绑定的端口上按未知域名处理。`client-ip-v1`：`NodeConfig.client_address` 为集群的访客 IP 来源，PROXY protocol 模式时每个 `Listener.proxy_protocol` 都为真，可信代理报头模式由 nginx realip（`real_ip_recursive on`）读报头；回源 `X-Forwarded-For` 为收到的链加直连对端（`$realip_remote_addr`），规则字段 `ip.peer` 为直连对端，可信 CIDR 永不封禁、不计入 CC 单 IP 计数。`l4-v2`：`L4App.port_end`（端口段，stream `listen` 端口区间）、`L4Origin.port` 为 0 表示取到达端口、`L4App.certificate_id` / `tls_minimum_version`（stream `ssl_client_hello_by_lua` / `ssl_certificate_by_lua` 按 SNI 校验后终结 TLS，证书材料随 L4 表下发）。监听端口与访客 IP 是集群的当前状态：回滚沿用当前的端口与设置，网站的端口与跳转选项取当前值（`refreshDerived(config, edge)`）。跨语言内容哈希向量 `content_hash_vector_v0230.json`。

| 管理操作 | 审计 |
| --- | --- |
| 修改网站规则 | `site.rules_update`（发布该网站的集群，原因 `rules_updated`） |
| 修改全局规则 | `platform.rules_update`（发布全部集群） |
| 修改批量重定向 | `site.bulk_redirects_update`（发布该网站的集群，原因 `rules_updated`） |

行为见 [规则、IP 名单与 GeoIP](docs/guide/rules.md) 与 [源站与缓存](docs/guide/origins-and-cache.md)。

## 四层转发

TCP / UDP 的 L4 应用由节点的 stream 子系统转发，控制台负责端口、配置、DNS 与统计：

1. 端口池（`cluster_port_pool`）只在控制台使用：L4 应用的端口必须落在其集群该协议的端口池内（1024–65535，同协议不重叠，不含集群 HTTP / HTTPS 监听的端口）。端口池与应用的写入在集群的 advisory lock 下串行校验；修改端口池不发布 revision。
2. L4 应用（`l4_app`、`l4_origin`）随集群 revision 发布：启用的应用编译为 `NodeConfig.l4_apps`（按 id 排序，带所引用 IP 名单的 id），`required_features` 加 `l4-v1`；停用的应用不下发。源站遵守与网站相同的源站地址策略。
3. 节点把端口、协议、是否接受 PROXY protocol 与发送版本渲染为 `stream {}` 中的 `server` 并 reload，旧 worker 继续服务已有的 TCP 连接直到结束；源站、被动健康检查参数、超时、名单与连接上限经本机控制 socket 热更新。只有既接受又发送 PROXY protocol 的应用使用 Lua 中继，其余（含 v2）由 nginx 原生转发。
4. DNS：`compileBindingPlan` 为每个启用的应用写 `<应用 id>.<集群域名>` CNAME（开启线路别名时另有 `<线路>.<应用 id>.<集群域名>`），与网站共用汇总记录、解析线路与备用节点组。
5. 统计：节点在 `ReportStatsV2Request.l4_stats` 中上报每个应用每分钟的 `connections`、`refused`、`peak_concurrent`、`bytes_received`、`bytes_sent`，与网站的分钟桶同批，共用批次序号去重；控制台只接受节点所在集群的应用，写入 `l4_minute_stats`（不汇总，保留 7 天），`l4Apps.stats` 按范围以 60、300 或 3600 秒分桶。
6. 回滚与金丝雀的稳定版本按当前状态处理 L4 应用：当前停用的应用不下发；已删除、端口已不在端口池内或引用已删除名单的应用使运营者的回滚失败（`ROLLBACK_RESOURCE_UNAVAILABLE`），在稳定版本中被略去。

| 限制 | 值 |
| --- | --- |
| 每个集群的 L4 应用 | 最多 256 个（`MAX_L4_APPS_PER_CLUSTER`），超出返回 `L4_APP_LIMIT` |
| 每个集群的端口池 | 最多 64 个 |
| 每个应用的源站 | 1–32 个 |

| 管理操作 | 审计 |
| --- | --- |
| 修改端口池 | `cluster.port_pools_update`（不发布 revision） |
| 新建、修改、删除 L4 应用 | `l4_app.create`、`l4_app.update`、`l4_app.delete`（发布应用的集群，原因 `l4_app_created`、`l4_app_updated`、`l4_app_deleted`） |
| 启用、停用 L4 应用 | `l4_app.enable`、`l4_app.disable`（原因 `l4_app_updated`） |

行为见 [四层转发](docs/guide/l4.md)。

## 域名匹配与未知域名

proto `v0.25.0` 增加两项能力。`domains-v2`：`Domain.match`（`SUFFIX` 任意层级子域名、`REGEX` 整串匹配的正则）与 `Domain.order`（正则的优先级键：网站创建时间的毫秒数 × 16 + 网站内正则的序号），停用网站的 `OfflineHost.match`。`unknown-host-v1`：`NodeConfig.unknown_hosts`（未知域名与节点 IP 访问各自的处理：平台页、444、默认网站；未知 SNI 用默认网站的证书；扫描防护的阈值与封禁时长）与 `AutoBan.scope`（扫描防护的平台范围封禁）。精确与 `*.` 域名、默认设置不进入编码，没用到的配置与之前逐字节相同。

1. 控制台保存域名时按 UTS #46（`tr46`，非过渡处理）把 Unicode 主机名转为 Punycode；正则使用规则引擎的正则子集，字母须小写，形状受限（`domainPatternError`：最多两个可重复的量词，固定次数 `{n}` 不算；各组的选项与可选部分相乘 ≤ 16；`{n,m}` 之外没有逗号），它约束节点上 nginx 不设上限的 PCRE 匹配。控制台进程由 `lib/regexp-engine.ts`（`services/cache-tasks.ts` 导入）开启 V8 的 `--enable-experimental-regexp-engine-on-excessive-backtracks`：回溯过多的匹配改由线性引擎完成，不会卡住单进程的控制台。同一写法的同一名称只能属于一个网站；不同写法可以重叠，节点按「精确 > `*.` > 最长的 `.` 后缀 > 正则（按 `order`、网站 ID）」查找；IP 字面量与空 Host 只匹配精确名称，超过 253 字符的 Host 不试正则。控制台按 Host 找网站时与节点一致（`matchHost`，`inPatternOrder` 与编译器共用正则的顺序），节点 sitemap 预热按同一顺序（共享向量 `host_match_vectors.json`）。界面只把单一文字的标签显示为 Unicode。
2. 节点 Lua 在共享字典里按 `host:`、`wild:`、`sfx:` 键查找，正则随站点表设置下发、每个版本编译一次（`ngx.re` 的 `jo`，有正则时 `lua_regex_cache_max_entries` 按数量放大）；`.` 与正则的命中放在单独的 LRU，不挤占精确域名的缓存。经后缀或正则找到的主机只在证书 DNS 名称覆盖它时完成 TLS 握手，证书不覆盖时也不做强制 HTTPS 跳转。
3. 配置里有 `.` 或正则域名（或交给默认网站）时，节点把 `*.x` 渲染为一级的正则 `server_name`，每个后缀（长者在前）与正则（按优先级，区分大小写，不设 PCRE 上限）各一个 server 块排在所有网站之后（正则不匹配超过 253 字符的 Host），节点 IP 访问的 Host（`_`、IPv4、`[IPv6]`）只按精确名称匹配，它们的正则名排在所有其他正则名之前，放在节点 IP 访问所用的 server 块上，nginx 选中的 server 块与 Lua 路由到的网站一致；未绑定当前端口的网站的名称写进默认网站（未知域名交给它且它在这个端口上时）或通用 server 的块，不取别的网站的 server 级设置。交给默认网站时它的 server 块为 `default_server`，没有 Host 的请求进入名为 `_ ""` 的 server 块（通用 server，节点 IP 访问交给默认网站时是带默认网站设置的那个），仍是节点 IP 访问，明文监听保留 h2c。交给默认网站的请求的缓存键总是包含 Host；强制 HTTPS 时默认网站没有证书返回 503，只在打开 `default_certificate` 且证书覆盖主机名时跳转。
4. 未知域名、节点 IP 访问（Host 为 IP 或空）与网站未绑定的端口按集群设置处理；停用网站的域名保持停用页。扫描防护按 `ip.src`（IPv4 地址、IPv6 /64）在 `edgeweir_cc` 中计数，超过阈值时节点建立平台范围的自动封禁并经 `ReportBans` 上报（原因 `unknown_host_scan`），控制台保存为 `scope = platform`、`cluster_id` 为空的自动封禁（覆盖其他集群可信代理或其他集群节点地址的不分发，只留在上报节点；覆盖本集群节点地址或放行名单的立即解封并记下上报节点的集群，只发给该集群的节点；未共享的封禁在控制台解封时发给全部支持 `unknown-host-v1` 的节点，删除条件按该集群用过的最长扫描封禁时长计算）；节点不计数平台放行名单与本集群的可信代理，内核封禁不丢弃本集群的可信代理。
5. CNAME 前缀：新建网站与 L4 应用随机 8 位，已有对象保持 UUID。修改后旧前缀写入 `cname_retired`（自动模式下从未写入服务商的不保留），DNS 计划保留 24 小时（立即发布原因 `cname`），每分钟的 `dns.reconcile` 按集群删除到期的旧前缀并发布（原因 `cname_expired`，一个集群失败不影响其他集群与之后的对账）；对象可以取回自己仍在过渡期内的旧前缀，包括升级前的 UUID。前缀在网站与 L4 应用之间全局唯一，不能是 `all`、`all-<n>` 或任一绑定的汇总记录名与线路名。

| 管理操作 | 审计 |
| --- | --- |
| 修改未知域名设置 | `cluster.unknown_hosts_update`（发布集群，原因 `unknown_hosts_updated`） |
| 修改网站 / L4 应用的 CNAME 前缀 | `site.cname_update` / `l4.cname_update`（发布集群的 DNS，原因 `cname`） |

行为见 [域名与未知域名](docs/guide/domains.md)。

## 节点通道

Connect-RPC over HTTPS，由控制台进程自己终结 TLS。

| 项 | 值 |
| --- | --- |
| 内部 CA | ECDSA P-256，有效期 10 年，首次启动生成；私钥信封加密后存入 `pki_authority` |
| 服务端证书 | 每次启动由内部 CA 签发，有效期 90 天；进程每小时检查一次，剩余不足三分之一时重新签发，系统设置中的节点通道地址改变时（经 LISTEN/NOTIFY 通知每个实例）立即重新签发，新握手使用新证书，已建立的连接不受影响；SAN 包含 `EDGEWEIR_NODE_API_URL` 的主机名（未设置时为 `EDGEWEIR_PUBLIC_URL` 的主机名）、`EDGEWEIR_NODE_API_HOSTNAMES`、系统设置中保存的节点通道地址及此前生效过的地址的主机名（最近 32 个，没有节点或探针再用某个名称连接时可在系统设置中移除）、`localhost`、`127.0.0.1`、`::1` 与容器主机名 |
| 节点证书 | CN 为节点 ID，仅客户端认证，有效期 30 天（服务端证书与节点证书都从签发前 1 小时起生效，容忍节点时钟偏慢）；剩余不足三分之一时 `ReportStatus` 提示调用 `RenewCertificate`。续期后旧证书（`node.previous_cert_serial`）继续有效，直到节点第一次用新证书认证；未装上新证书的节点用旧证书再次续期。已停用的节点也可以续期，其他调用仍被拒绝 |
| 探针证书 | CN 为探针 ID，`O=Edgeweir Probe`（节点证书为 `O=Edgeweir Node`），仅客户端认证，有效期 30 天；剩余不足三分之一时 `GetProbeTargets` 提示调用 `RenewProbeCertificate`，续期后旧证书的处理与节点相同。节点通道按组织区分：探针证书只能调用 `ProbeService`，`NodeService` 拒绝一切非节点证书；节点证书只在节点兼任探针时调用 `GetProbeTargets`、`ReportProbeResults`，不能注册或续期探针 |
| 心跳 | 间隔 15 秒；`WatchConfig` 每 15 秒发送 keepalive |
| WebSocket 入口 | Web 端口的 `GET /node-channel`（子协议 `edgeweir-node-channel`，`node-channel/websocket.ts`）：每个 WebSocket 对应一条到本进程节点通道端口的回环 TCP 连接，节点通道的 TLS 在 WebSocket 内运行，校验与 `:8443` 相同。`EDGEWEIR_NODE_API_WEBSOCKET=true`、生效的节点通道地址为 `wss://` / `ws://`，或系统设置中曾保存过这样的地址（没有节点或探针再经入口连接时可在系统设置中关闭）时开放，否则 404；拒绝带 `Origin` 的请求（403）与未请求子协议的请求（400）。节点的连接来源地址取 WebSocket 请求的客户端地址（`resolveClientIp`） |

注册顺序：

1. 运营者生成安装命令：一次性 token（有效期 5 分钟至 7 天，默认 60 分钟，库中只存 SHA-256）与内部 CA 的 SHA-256 指纹（`--ca-sha256`）。token 经 `EDGEWEIR_TOKEN` 环境变量传递。
2. 节点核对服务端证书链中的 CA 指纹，再发送 token 与本地生成的 CSR（`Enroll`）。
3. 控制台验证 CSR 签名，签发节点证书，在同一事务内把 token 标记为已用并写审计。

安装命令与 `install.sh` 的校验见 [接入节点](docs/deploy/nodes.md)。

控制台绝不保存 SSH 凭据；节点只经控制台生成的一次性安装命令接入，由节点主动注册。SSH 安装（`sshInstalls.*`）由控制台登录主机一次、运行同一个命令：凭据与任务状态只在进程内存里，主机密钥须经确认（见 [接入节点](docs/deploy/nodes.md#ssh-安装)）。

除 `Enroll`、`EnrollProbe` 外的 RPC 都要求经内部 CA 校验的客户端证书，且序列号等于库中记录的当前序列号：证书轮换后旧证书立即失效，删除节点或探针时序列号写入 `node_certificate_revocation`。停用或删除的节点每次 RPC 都被拒绝，打开的 `WatchConfig` 流随之关闭；停用的探针只能续期证书。

| RPC | 用途 |
| --- | --- |
| `Enroll` | 用一次性 token 和 CSR 换取节点证书 |
| `RenewCertificate` | 轮换节点证书 |
| `WatchConfig` | 服务端流：revision 通知、任务通知、封禁通知（`bans-v1`）、keepalive |
| `GetConfig` | 快照或相对 `base_revision` 的 diff，附 revision 回执 |
| `ReportStatus` | 心跳、应用回执、源站健康状态与错误码（被动检查与主动检查分别上报）、封禁状态、主机指标（`metrics-v1`）、缓存区用量（`cache-zone-v1`，存入 `node.cache_usage`）、在用的节点通道地址（`channel-follow-v1`，与本次连接的 TLS 服务器名一起存入 `node.channel`）、节点时钟相对控制台的偏差（`clock_offset_millis`，存入 `node.clock_offset_ms`）、`locate_address` 的位置（`location`，存入 `node.location`）；响应的 `probe` 告诉节点是否兼任探针，`channel` 给出当前的节点通道地址（`channel-follow-v1`），`console_time` 是控制台应答时的时间，节点以它与本次请求往返的中点之差作为下次上报的时钟偏差，`locate_address` 是节点在概览地球上的定位地址（第一个公网调度地址，否则连接来源的公网地址） |
| `CheckChannel` | 无副作用：返回证书对应的节点 ID、当前的节点通道地址与控制台时间，停用的节点也可调用；节点切换地址前、`edgeweir-node set-server` 用它检查新地址，`edgeweir-node diagnose` 用它检查连通性与时钟 |
| `ReportStats`、`ReportStatsV2` | 按分钟预聚合的流量统计（`ReportStatsV2` 另含 L4 应用的分钟统计，`l4-v1`）；按批次序号去重 |
| `ReportLogs` | 采样访问日志；按批次序号去重 |
| `ReportNodeLogs` | 节点自己的警告、错误与白名单事件（agent、监督进程、OpenResty 的 error log，`node-logs-v1`）；按批次序号去重，存入 `node_log_entry`；控制台入库前再脱敏一次，节点报告的限速与积压丢弃条数记为一行 `dropped` |
| `UploadDebugLogs` | 节点对 debug 日志拉取任务（`DebugLogsTask`，`debug-logs-v1`）的一次性回答：内存缓冲区中匹配的条目，最多 10,000 条 / 4 MiB；控制台再脱敏一次，存入 `node_debug_log` |
| `GetOriginCredentials` | 本集群网站引用的 S3 源站密钥、PURGE 密钥（`site_secret`）与访问鉴权规则的密钥（`site_auth_rule`，JSON）；后两种 `access_key_id` 为空 |
| `SubmitPurge` | 节点转交的 PURGE 请求（`site-content-v1`）：控制台确认节点所在集群服务该网站、网站开启了 PURGE 且 URL 属于网站，以节点身份创建 URL 刷新任务（来源 `purge_method`），每个网站每分钟至多 120 个 |
| `GetCertificates` | 本集群网站引用的证书链与私钥（含网站的其他证书） |
| `GetSessionTicketKeys` | 本集群的 TLS 会话票据密钥（80 字节），只能取到本集群的 |
| `PullTasks`、`ReportTaskResult` | 刷新预热、升级与 debug 日志拉取任务 |
| `GetBans`、`ReportBans` | 按序号增量拉取本集群的封禁；上报节点的自动封禁 |
| `EnrollProbe`（`ProbeService`） | 用一次性探针 token（`ewp_`）和 CSR 换取探针证书；与 `Enroll` 相同的请求大小限制，token 只在注册成功时消耗 |
| `RenewProbeCertificate` | 轮换探针证书（节点经 `RenewCertificate`） |
| `GetProbeTargets` | 探测目标（节点、地址、端口、方式、PROXY protocol）、间隔、超时与尝试次数；请求带探针在用的节点通道地址、响应给出当前地址（`channel-follow-v1`，存入 `probe.channel`） |
| `CheckProbeChannel` | 探针版的 `CheckChannel`（只接受探针证书） |
| `ReportProbeResults` | 一轮探测结果，每次至多 10000 条；之后立即对涉及的集群求值 |

revision 回执由主密钥封装（用途 `node.revision_receipt`，绑定节点 ID），内容为集群、revision 与内容哈希。节点把回执保存在本地并在 `ReportStatus` 中带回；节点报告的已应用 revision 高于控制台最新 revision 且回执无效时，请求被拒绝。轮换主密钥期间，旧主密钥封装的回执仍有效。

## 证书与 DNS

`edgeweir-certd` 负责 ACME 签发、续期、吊销与 DNS 记录操作。

1. pg-boss 队列 `certificates.sweep` 每分钟选出待签发与到达 `renew_at` 的证书（新申请与手动续期在前，其余按 `renew_at`，同时处理 3 张）。失败后按剩余有效期退避（十分之一，10 分钟到 12 小时；首次签发 1 小时）；因名称未解析到节点（`http01_dns_not_pointing`）失败的 HTTP-01 证书，每 5 分钟重新解析一次，解析正确后立即重试。已签发的证书按 CA 的 Retry-After（1 到 24 小时，默认 6 小时）查询 ARI 续期窗口，窗口早于 `renew_at` 时提前续期。
2. worker 启动 `EDGEWEIR_CERTD_BIN`（镜像内为 `/usr/local/bin/edgeweir-certd`），环境变量只保留 `PATH` 与 `EDGEWEIR_DNS_TEST_ENDPOINT`。目录 URL、它的 CA 证书（`rootCa`，与系统信任库一起使用）、EAB 与密钥类型（`ec256` / `rsa2048`）都在请求参数中：内置 CA（Let's Encrypt、ZeroSSL、Google Trust Services）的目录写在 `ACME_CA_DIRECTORIES`，`custom` 取系统设置 `acme_directory`（URL、EAB key id、信封加密的 HMAC 密钥，用途 `system_setting.acme_directory`；CA 证书；保存时读取目录得到的 `meta.caaIdentities`），各字段没有保存时取 `EDGEWEIR_ACME_DIRECTORY` / `EDGEWEIR_ACME_CA_FILE`。
3. 向 stdin 写一行 JSON 请求（命令与参数，含 ACME 账户与 DNS 凭据）。certd 在 stdout 上逐行输出 JSON 事件（`account`、`http01.present`、`http01.cleanup`、`dns01.prepare`、`dns01.cleanup`），控制台处理后在 stdin 回复确认；最后一行为结果。
4. `http01.present` 一次带上订单的全部 HTTP-01 挑战：写入 `acme_challenge`，每个相关集群只发布一个 revision，等节点应用后 certd 再请 CA 验证（同时 4 个）；`http01.cleanup` 只删行，不发布（挑战到期或本次操作结束后，节点与下一个 revision 都不再带它）。挑战 revision 不计入 200 个保留数，一小时后删除。`dns01.prepare` 在 certd 写入 TXT 记录之前把清理责任登记到 `dns_challenge_lease`；完成、失败或重启后只清理本次操作写入的值。`account` 事件的 ACME 账户信封加密后写入 `acme_account`，同一目录、EAB key id 与邮箱的证书共用一个账户；证书记下所用账户（`certificate.acme_account_id`），账户列表据此计数，仍被证书使用的账户不能删除（`ACME_ACCOUNT_IN_USE`）。worker 启动时 `maintenance.link-acme-accounts` 为此前签发的证书补上账户，并把环境变量时代签发（最近目录不是所选内置 CA 的目录）的证书记为 `custom`。
5. 结果写回 `certificate`：证书链（只存证书）、指纹、到期时间、下次续期时间与信封加密的私钥（PKCS #8）；带 `bindSiteId` 的申请（网站 HTTPS 页签的一键启用，之前由 `https.check` 一次列出节点、解析、DNS 凭据与 CAA 的全部阻碍）在同一事务内绑定到网站（不改强制 HTTPS 等其他设置）；引用该证书的集群发布新 revision。

网站证书尚未覆盖的域名（证书正为新域名重签）在集群全部活动节点具备 `tls-pending-domains-v1` 时带 `Domain.tls_pending` 下发（proto v0.19.0），节点只以 HTTP 服务它们；否则这些域名在新证书签发前不下发。

上传与签发结果都不接受 EC 密钥使用显式曲线参数的证书，节点（Go `crypto/tls`）无法加载它们。此前保存的上传证书由 worker 启动时的 `maintenance.check-certificates` 解开私钥检查：节点无法加载的标记为 `error`，`last_error` 为 `certificate_chain_explicit_curve` 或 `certificate_key_explicit_curve`，并写审计日志（`certificate.unloadable`）。网站 HTTPS 保存时直接检查所选证书，这类证书以 `CERTIFICATE_CHAIN_EXPLICIT_CURVE` / `CERTIFICATE_KEY_EXPLICIT_CURVE` 拒绝；已绑定它的网站不被自动改动，换绑其他证书或取消证书后，新 revision 才能在该集群的节点上应用。

| 限制 | 值 |
| --- | --- |
| 单次调用时长 | `dns.*` 5 分钟，其他 8 分钟，超时 `SIGKILL` |
| stdout 输出上限 | `dns.*` 命令 16 MiB，其他 2 MiB |
| stderr | 丢弃（依赖库的诊断信息可能包含凭据） |
| 命令 | `version`、`providers`、`obtain`、`renew`、`revoke`、`renewal-info`、`dns.list`、`dns.set`、`dns.present`、`dns.cleanup`、`dns.zones`、`dns.test` |
| DNS 服务商 | 服务商目录 `helpers/certd/catalog.json`，见 [服务商与凭据](docs/guide/dns.md#服务商与凭据) |

DNS 调度按集群绑定（`dns_binding`，模式为不管理、手动或自动）：`dns.reconcile` 每分钟按健康节点与网站域名计算每个自动模式集群的记录（每个集群一份地址记录，`all.<域名>` 按解析线路各一组，每个网站一条 CNAME；节点地址与备用节点组见[区域探针与智能调度](#区域探针与智能调度)），生成该集群的 `dns_revision`，写入绑定所选服务商账号（`platform_dns_provider`）的区域；各集群各自发布与对账，一个服务商不可用不影响其他集群；同一集群同一时间只有一个进程在写（`dns_lease`）。节点在新版本发布后 2 分钟内应用期间保留在记录中。写入外部记录之前先在 `dns_managed_name` 登记名称，部分写入可修复；新记录先于被替换的记录写入。手动模式只生成需要手动创建的记录与 zone 文件，不写 DNS。DNS 调度的服务商账号与 DNS-01 凭据使用同一份服务商目录。网站的域名保存后即参与路由，一个域名只属于一个网站。行为说明见 [HTTPS 与证书](docs/guide/https.md) 与 [DNS 调度与告警](docs/guide/dns.md)。

## 网站 TLS：多证书、客户端证书与会话复用

1. 网站的第一张证书在 `site.certificate_id`，其余最多 3 张在 `site_certificate`（位置 1–3，外键 `restrict`）；保存时网站每个域名至少被一张覆盖。IR 的 `Site.additional_certificate_ids` 按网站的顺序下发，有其他证书的配置要求 `multi-certificate-v1`。节点在 `ssl_client_hello_by_lua` 按 ClientHello 每次只设置一张证书（只考虑客户端能用的密钥类型，其中精确名称优先于泛域名，再优先 ECDSA，最后按网站中的顺序），OCSP 装订随所选证书。
2. 客户端证书在 `site.tls_settings`（模式、CA PEM、深度、是否传递），IR 为 `Site.client_certificate`，要求 `client-cert-v1`；规则读取 `tls.client.*` 时同样要求。节点用 `ngx.ssl.verify_client` 请求证书，握手不中止，结果在请求阶段判定（「必须」时 403 `client-cert-required`）。访客自带的 `X-Client-*` 请求头在所有网站删除。与 HTTP/3 互斥（`CLIENT_CERTIFICATE_HTTP3`）。
3. 会话复用：节点的 HTTPS 监听使用 `ssl_session_cache shared:edgeweir_tls:16m`、`ssl_session_timeout 1h`，`ssl_early_data off` 显式写出；每个网站有自己的会话上下文（`SSL_set_session_id_context`），会话只在同一网站复用。票据密钥按集群（`session_ticket_key`，`next`、`current`、`previous`），有网站使用证书的集群在发布时创建；IR 只含 id 与角色（`NodeConfig.session_ticket_keys`，按 id 排序，不要求能力，旧节点忽略），节点以 `GetSessionTicketKeys` 取得 80 字节密钥，密钥在第一次被取用时生成，信封加密保存（用途 `session_ticket_key.secret`）。
4. `maintenance.rotate-session-ticket-keys` 每小时检查一次，最新的密钥满 12 小时就轮换（与挑战密钥相同的方式）；最新 revision 带票据密钥的集群发布新 revision（原因 `session_ticket_keys_rotated`），审计 `cluster.session_ticket_keys_rotate`。节点按 current、previous、next 的顺序写 `ssl_session_ticket_key`，文件名随密钥变化，轮换时 reload。

## 源站保护：回源客户端证书与 Origin CA

1. 两个 CA 与节点通道 CA 分开，都在 `pki_authority`（`origin-client`、`origin-ca`），ECDSA P-256，私钥信封加密（用途 `pki_authority.private_key_envelope`，绑定行 ID），由运营者在证书页创建：回源客户端 CA 有效 10 年，Origin CA 20 年。
2. 回源客户端证书按集群签发（`origin_client_certificate`，CN 为集群 ID，O 为 `Edgeweir Origin Client`，仅 clientAuth，90 天），私钥信封加密（用途 `origin_client_certificate.private_key_envelope`）；网站开启「出示客户端证书」时签发，`maintenance.rotate-origin-client-certificates` 每小时检查，剩余不足 30 天时签发新证书并为最新 revision 带客户端证书的集群发布新 revision（原因 `origin_client_certificate_rotated`）。旧证书留到过期，过期 7 天后删除。IR：`OriginPool.client_certificate_id` 与 `NodeConfig.origin_client_certificates`（`CertificateRef`，按 id 排序），要求 `origin-mtls-v1`；节点以 `GetCertificates` 取得证书与私钥（只发给已发布 revision 引用它的集群）。
3. 节点把私钥写到 `<prefix>/conf/origin-client/<id>-<指纹前 16 位>.key`（0600，属主为 nginx worker 用户），证书写到同名 `.crt`；三种回源层（HTTP/1.1、HTTP/2、gRPC）都渲染 `*_ssl_certificate $edgeweir_origin_cert` 与 `*_ssl_certificate_cache`，由 `balancer_by_lua` 按所选源站设置（S3 与 HTTP 源站为空，不出示）。保持连接池的键是 SNI、信任方式与客户端证书（`edgeweir.origin.pool_key`），不同证书或信任方式的请求不复用连接。主动健康检查出示同一张证书。
4. Origin CA 签发的源站证书在 `origin_certificate`（主机名、密钥类型、来源 `generated` / `csr`、序列号、吊销时间），不保存私钥（生成的私钥只返回一次），也不能作为面向访客的证书上传（`CERTIFICATE_ORIGIN_CA`）。吊销时控制台用 Origin CA 重新签发 CRL（只列未过期的已吊销证书，`nextUpdate` 为 CA 到期时间），存于 `pki_authority.crl_pem`，并为信任 Origin CA 的集群发布新 revision（原因 `origin_certificate_revoked`）；回滚也使用当前的 CRL 与客户端证书。
5. 信任：`OriginPool.tls_trust`（`ORIGIN_TLS_TRUST_ORIGIN_CA`）只在校验开启、池中没有 S3 源站时可用，配合 `NodeConfig.origin_ca`（证书与 CRL），要求 `origin-ca-v1`。节点只在有网站信任 Origin CA 时渲染 `origin-oca[-h2|-grpc].sock` 三个回源层，用 `*_ssl_trusted_certificate` 与 `*_ssl_crl` 指向 `<prefix>/conf/origin-ca/<内容哈希>.pem` / `.crl`（文件名随内容变化，吊销触发 reload）。nginx 的 CRL 检查覆盖整条链，因此 Origin CA 只能单独作为信任，不能与系统 CA 合用。
6. 轮换：`pki_authority` 每行有 `kind`（`node-channel`、`origin-client`、`origin-ca`）、`status`（`active` 签发、`next` 只被信任、`previous` 被替换但仍受信任）与 `generation`，`(kind, status)` 唯一；第一代的 ID 就是 kind，之后为 `<kind>-g<n>`，名称加 ` G<n>`（两个同时受信任的 CA 主题不同，OpenSSL 按主题找签发者与 CRL）。`origin_certificate` 与 `origin_client_certificate` 记录签发它的 `authority_id`。Origin CA：`rotate`（新 CA 签发，旧的成为 `previous`，`NodeConfig.origin_ca_previous` 带旧 CA 与它自己的 CRL，要求 `origin-ca-rotation-v1`，集群活动节点缺少时拒绝）→ `retire`（删除旧 CA 行与私钥，节点不再信任）；新 CA 没有有效证书时可 `cancel`。吊销重建签发它的那个 CA 的 CRL；回滚与金丝雀的 stable 使用当前的两个 CA。回源客户端 CA：`rotate`（`next`，只出现在信任包里）→ `activate`（`next` 变为在用，各集群换上新 CA 的证书并发布；失败的由每小时的更换任务补上，签发时对在用 CA 行加 `FOR SHARE`）→ `retire`（还有集群出示旧 CA 的证书时拒绝）；`activate` 前可 `cancel`。每一步在同一事务中写审计（`origin_ca.rotation_start|retire|rotation_cancel`、`origin_client_ca.rotation_start|activate|retire|rotation_cancel`）。

## 访问鉴权

1. 网站最多 16 条鉴权规则（`site_auth_rule`，按 `position` 排序）：类型 `basic`、`forward`、`url_a`–`url_d`，范围（域名、路径前缀、扩展名、排除路径前缀）与该类型的设置；密钥（Basic 用户与 PBKDF2-HMAC-SHA256 哈希、URL 鉴权的主备密钥）是一份 JSON，信封加密在同一行（用途 `site_auth_rule.secret_envelope`，绑定规则 ID），每次变化 `secret_version` 加一。IR 为 `Site.auth_rules`（启用的规则按顺序，范围列表排序），只含密钥的引用（`credential_id`、`credential_version`），要求 `access-auth-v1`。
2. 节点以 `GetOriginCredentials` 取得本集群网站的规则密钥（与 S3、PURGE 密钥同一条路径），存进状态目录的 `credentials.json`（0600），解析后附到站点表进入数据面共享内存；密钥缺失时规则照常生效但没有用户或密钥，范围内的请求全部拒绝。
3. 边缘层 access 阶段：PURGE 方法之后选出第一条命中范围的启用规则，URL 鉴权立即解析并去掉签名（A、D 删查询参数，B、C 从规范化后的 `$uri` 去掉两段）；平台放行与拦截名单之后、规则阶段之前判定（明文 HTTP 且网站强制 HTTPS 时先跳转）。Basic 在 worker 内缓存结果（成功 60 秒、失败 10 秒），失败按网站与客户端网络限速（共享字典 `edgeweir_auth`）。转发鉴权以 `ngx.location.capture` 发子请求到内部 location `/./edgeweir-auth`，经回源层发往鉴权服务（源站地址策略、TLS 校验、规则的超时、只发转发列表中的请求头）；2xx 与 401 / 403 的应答可缓存在 `edgeweir_auth`。
4. 被拒绝的请求计入 `MinuteStats.auth_failures`（`node_minute_stats.auth_failures` 及小时、天汇总与 ClickHouse 镜像），网站「攻击」页签显示。控制台的「生成签名 URL」用主密钥在服务端计算，不保存、不下发。详见 [访问控制](docs/guide/access-control.md)。

## 访问控制

1. 网站的访问控制存在 `site.access_control`（jsonb：防盗链、UA 名单、CORS、地区、WebSocket、安全响应头六项，各项关闭时保留设置）与 `site.block_list_ids`、`site.allow_list_ids`（引用 `ip_list`，被引用的名单不能删除）；`accessControl.update` 只替换请求中出现的项并发布网站所在集群。
2. 编译器只把开启的项写进 `Site.access_control`（proto `v0.28.0`），能力 `access-control-v1`；地区访问控制按列表另要求 `geoip-city-v1` / `geoip-asn-v1`（行政区由控制台检查 `geoip-subdivision-v1`）。没有任何设置的网站编码与之前逐字节相同。来源、主机写法、Referer 解析、UA 通配与各项判定在 `@edgeweir/rule-engine` 有参考实现，与节点 Lua 共用测试向量。
3. 边缘层 access 阶段：确定网站后先算出「本站放行」（`ip.src` 在本站放行名单中），网站封禁与 CC 单 IP 封禁、本站拦截名单、地区、防盗链、UA 名单与 Under Attack / CC 挑战对它不生效；平台放行与拦截名单之后依次执行本站拦截名单 → 地区 → CORS 预检应答（204 / 403，不回源）→ 防盗链 → UA 名单 → 访问鉴权 → 规则阶段；WebSocket 升级在规则之后检查来源。响应头过滤阶段先加 CORS 响应头与安全响应头，再运行响应阶段的规则（规则优先），缓存命中同样生效。回源层对升级后的连接使用网站的 WebSocket 空闲超时，边缘层到回源层的本地一跳超时为 86400 秒。
4. `ipCheck.check` 只读：列出含有该地址的名单、覆盖它的有效封禁、各集群访客 IP 设置下的身份（可信代理、节点地址），并按边缘的顺序给出选定网站的结论；不查 GeoIP。详见 [访问控制](docs/guide/access-control.md)。

## WAF 动作、请求体与已验证爬虫

1. 规则动作仍存在 `edge_rule.action`：自定义 WAF 阶段新增封禁、自定义响应、断开连接与跳过，记录动作的 `accessLog`、限速的 `banSeconds`、配置动作的 `crs`。编译器只在使用时写出 `RuleAction` 34–43（proto `v0.29.0`，能力 `waf-v2`），默认值为零值（如封禁的 /32、/64 前缀写为 0）。CRS 排除存在 `site_waf.exclusions`：整站且不带目标的条目合并进原来的 `excluded_rule_ids`，带路径或目标的进 `SiteWaf.exclusions`。
2. 请求体字段与 `form_value`、`json_value` 只能用于请求阶段（能力 `rules-body-v1`）；引用它们的网站（或全局规则引用时所有网站）带 `Site.rules_body_limit`（`site.rules_body_limit`）。表单、multipart、JSON 的解析在 `@edgeweir/rule-engine` 有参考实现，与节点 Lua 共用测试向量。节点只在表达式求值到这些字段时读取请求体，且只读 `Content-Length` 不超过上限的请求；之后 CRS location 中的 ModSecurity 检查同一份已读的请求体。
3. 封禁动作与限速的超额封禁由节点经自动封禁通道写入并以 `ReportBans`（`AutoBan.rule_id`）上报；控制台存为来源 `rule`（原因 `waf_rule`、`rate_limit`，`trigger.ruleId`），与自动封禁共用唯一索引（含来源）、共享设置与每个集群的上限。记录规则要求写访问日志时，节点不论采样率写日志并带 `AccessLog.rule_ids`，控制台存入 `access_log.rule_ids`。
4. CRS 按路径：节点在边缘层按规范化路径判断排除条目与配置规则的 CRS 覆盖，把条目的内容令牌经内部头 `X-Edgeweir-Waf-Ex` 交给生成的 ModSecurity 规则（`ctl:ruleRemoveById` / `ctl:ruleRemoveTargetById`），覆盖改写 `X-Edgeweir-Waf` 的模式或不进入 CRS location；两个内部头在回源前删除。
5. `SiteProtection` 8–11（能力 `challenge-v2`）：放行已验证的搜索引擎爬虫（节点用自己的解析器做反向加正向解析，结果缓存在共享字典）、挑战页文案、挑战失败封禁（原因 `challenge_failures`）。存在 `site_protection` 的新列。详见 [规则](docs/guide/rules.md#waf-动作)、[OWASP CRS](docs/guide/waf.md#按路径覆盖与排除) 与 [挑战与 CC 防护](docs/guide/challenges.md#已验证的搜索引擎爬虫)。

## 访问日志字段与统计维度

1. 节点在边缘层确定网站后对每个请求查一次 GeoIP（worker 缓存命中时不访问 agent；这类查询 50 毫秒超时、失败后该 worker 5 秒内不再查询），日志与统计共用结果。日志的回源地址由回源层的内部响应头 `X-Edgeweir-Upstream` 带回边缘层（边缘层 `proxy_hide_header`，缓存命中不记录回源信息）。
2. 拦截原因由节点在拒绝处记录（`edgeweir.reasons`，同一请求以第一个为准）；确定网站之后被拒绝的请求都计入统计与日志。网站开启 `Site.log_blocked`（proto `v0.30.0`，能力 `access-logs-v2`）时，有拦截原因的请求不论采样率写日志，与记录规则共用每节点每网站每秒 100 条的额度；`log_query`、`log_headers`、`log_peer` 决定可选字段，控制台只在网站当前开启时保存。
3. 统计维度（`MinuteStats` 14–24，能力 `stats-dims-v1`，只用于统计）在节点每个 worker 的分钟桶中累积，分钟结束时与热门 URL / IP 一起写入共享字典 `edgeweir_topstats`；控制台按键相加（运营商与来源保留前 50），随分钟 / 小时 / 天汇总，`analytics.dimensions` 读取。AS 名称存 `asn_name`。
4. 按源站的回源计数（`MinuteStats.origins`，能力 `origin-stats-v1`，只用于统计）：节点在回源层的 log 阶段对每次回源尝试按网站与源站 ID 计数（尝试、无法连接、超时、TLS 失败、无效回答、5xx，以及有回答的尝试到响应头的时间：11 档直方图与总和），放进同一个分钟桶，每站每分钟至多 64 个源站。控制台只收 UUID 形式的源站 ID，存为 `origin_stats`（键 `<源站 ID>:<字段>`）并按键相加、随分钟 / 小时 / 天汇总；`sites.originQuality` 只给网站当前的源站，百分位在直方图档内线性估算。详见 [源站与缓存](docs/guide/origins-and-cache.md#回源质量)。
5. 访问日志保留期是系统设置 `log_retention`：PostgreSQL 的分区维护与写入、查询的最早时间按它计算；ClickHouse 在保存与进程启动后的第一次维护时执行 `ALTER TABLE access_log MODIFY TTL`。
6. `edgeweir-node accesslog` 经控制接口 `GET /v1/logs/tap` 读取共享字典 `edgeweir_tap`：只有查看者续期的标记存在时，log 阶段才为请求生成记录（10 秒过期，每节点每秒至多 2000 条），不受采样率影响，也不进入上报队列。节点不把访问日志写入本地文件。详见 [访问日志与 AccessKey](docs/guide/access-logs.md)。

## 网站标签、批量操作与复制设置

1. 标签存在 `tag`（`key` 为 NFC 后的小写名称，唯一）与 `site_tag`，只在控制台使用：不进入 `NodeConfig`，改标签不发布。写标签的事务先取咨询锁 `edgeweir.tags`，再按 id 顺序以 FOR KEY SHARE 锁网站行。`sites.list` 按 `tagIds`（任一 / 全部）筛选，`search` 也匹配标签名。
2. 批量启停与删除在一个事务里完成：每个变化的网站写与单个操作相同的审计，每个集群只发布一次（`publishRevision`，原因带网站数）；删除与 `deleteSite` 相同，先 `lockStats` 再补算用量。批量刷新复用多网站的整站刷新任务。
3. 复制设置（`services/site-copy.ts`）把网站的设置分成 16 个部分，每个部分有「读（填入默认值，可比较）→ 按目标检查与调整 → 写」三步，检查与各页签保存时相同（源站组、域名、证书与 HTTPS 端口、IP 名单 FOR SHARE）。源的值读一次（访问鉴权密钥只在内存中解密），每个目标一个事务：只写有变化的部分，以该目标发布其集群并审计 `site.settings_copied`；失败的目标整体回滚。预览执行同一过程后回滚事务。访问鉴权密钥、PURGE 密钥与 S3 密钥复制或克隆时用主密钥为新行重新加密（信封绑定新的记录 id）。复制与克隆不在源与目标之间保存关联，之后修改源网站不影响目标。详见 [管理多个网站](docs/guide/site-management.md)。

## 图片格式转换

1. 网站设置存于 `site.image_convert`（jsonb，`{}` 为默认值、关闭）；只在开启时编译为 `Site.image_convert`（proto `v0.31.0`，能力 `image-convert-v1`），关闭的网站配置与之前逐字节相同。设置变化是热更新。
2. 边缘层在缓存判断之后、对会被缓存的 GET / HEAD 请求，按 `Accept` 选出类别（avif > webp > 原图；只认明确列出的类型，含 `text/html` 的导航请求与扩展名不是源类型的路径为原图），把类别以 `|i=<类别>` 加到缓存键末尾（清缓存时间戳之前；原图的键不变），变体请求不分片并改走 upstream `edgeweir_image`（agent 的 `image.sock`），`X-Edgeweir-Image` 带上类别、质量、范围与原本的回源层名称。有资格的图片响应加 `Vary: Accept`。
3. agent 的转换器把请求原样（方法、原始 URI、请求头，去掉 `X-Edgeweir-Image`）转发给该回源层，回源层照常选源站、写 `X-Accel-Expires`；回答是 200、所选源类型、不超出大小与像素范围时，在子进程 `edgeweir-node imgconv` 中转换（纯 Go：gen2brain/webp 与 gen2brain/avif 以 `nodynamic,wasm2go` 构建，即 libwebp 1.6.0、libavif 1.4.2 / aom 3.14.1 转写成的 Go 代码；解码用标准库）。子进程 `RLIMIT_DATA` 为估算内存加 256 MiB，不能写文件、清空能力集、`GOMAXPROCS=1`，超时即杀。转换后的响应改 `Content-Type`、`Content-Length` 与 `ETag`（加 `-webp` / `-avif`），带内部头 `X-Edgeweir-Image-Saved`（边缘层对访客隐藏，命中时同样读取）；失败、超限或不更小时返回原图，只有拿不到转换名额时把 `X-Accel-Expires` 限到 60 秒。回源层为让边缘层用旧副本而断开时，转换器同样断开。
4. 并发数、内存总量与超时是节点参数（`--image-workers`、`--image-memory-mb`、`--image-timeout`）；`--image-workers 0` 时不监听 `image.sock`、不上报 `image-convert-v1`，开启转换的配置被拒绝并保留 last-known-good。
5. 节省的字节数在边缘层 log 阶段按分钟累加（完整的 200 GET 响应），经 `MinuteStats.image_bytes_saved` 上报，进入分钟、小时、天统计与视图 `traffic_hour_stats`。详见 [图片格式转换](docs/guide/image-convert.md)。

## 面向代理的 Markdown

1. 网站设置存于 `site.markdown`（jsonb，`{}` 为默认值、关闭）；只在开启时编译为 `Site.markdown`（包含与排除前缀，排序去重；proto `v1.9.0`，能力 `markdown-v1`），关闭的网站配置与之前逐字节相同。设置变化是热更新。
2. 边缘层在缓存判断之前、对 GET / HEAD 请求，路径有资格（没有扩展名或是 HTML 类扩展名，前缀命中）时给 HTML 与 Markdown 响应加 `Vary: Accept`；`Accept` 明确列出 `text/markdown`（q > 0）时，请求不分片并改走 upstream `edgeweir_markdown`（agent 的 `markdown.sock`），`X-Edgeweir-Markdown` 带上原本的回源层名称；被缓存的请求在缓存键末尾加 `|m=md`（清缓存时间戳之前；HTML 的键不变），刷新标记、Cache-Tag 与缓存代数作用于两种变体。`Vary` 只在边缘层发给访客时添加，缓存的对象不带，缓存不会按每个访客的 `Accept` 拆分。
3. agent 的转换器以 GET（HEAD 同样，Markdown 的头取决于整个文档）、去掉条件与 Range 头、只接受 identity / gzip 编码，向该回源层取完整文档；回答是 2xx（不含 204、205、206）的 `text/html`、gzip 解压后不超过 6 MiB 时，在子进程 `edgeweir-node mdconv` 中转换（`JohannesKaufmann/html-to-markdown` v2 与 `golang.org/x/net/html`，字符集由 `x/net/html/charset` 识别）：去掉导航、页面级页眉页脚、侧栏、表单、脚本与隐藏元素，只有一个可见 `<main>` 时只转换它，链接改为绝对地址，前面加 YAML 头信息，后面加 JSON-LD。子进程的限制与图片转换相同（`internal/sandbox`）。转换后的响应改 `Content-Type: text/markdown; charset=utf-8`，加 `X-Markdown-Tokens` 与默认的 `Content-Signal`，去掉 `ETag`、`Last-Modified` 与编码、范围头，带内部头 `X-Edgeweir-Markdown-Converted`（边缘层对访客隐藏，命中时同样读取）；失败、超限或为空时原样返回，只有拿不到转换名额或源站太慢时把 `X-Accel-Expires` 限到 60 秒。
4. 并发数、内存总量与超时是节点参数（`--markdown-workers`、`--markdown-memory-mb`、`--markdown-timeout`）；`--markdown-workers 0` 时不监听 `markdown.sock`、不上报 `markdown-v1`，开启转换的配置被拒绝并保留 last-known-good。
5. Markdown 响应数在边缘层 log 阶段按分钟累加（完整的 200 GET 响应），经 `MinuteStats.markdown_responses` 上报，进入分钟、小时、天统计与视图 `traffic_hour_stats`。详见 [面向代理的 Markdown](docs/guide/markdown-agents.md)。
## 分层缓存

1. 全局设置存于 `system_setting` 的 `tiered_cache`（拓扑、上层端口 8444、自定义的节点与节点组），网站设置存于 `site.tiered_cache`（null 跟随全局）。ADR-0073。
2. 参与的节点：集群中 10 分钟内有心跳、上报 `tiered-cache-v1` 的活动节点；能作上层的还要上报 `tier-upper-v1`（节点证书带 serverAuth 与 SAN `<节点 ID>`，旧证书的节点由心跳的 `renewCertificate` 每天至多续期一次）并有主调度地址（IPv4 优先）。
3. 选择（`config-compiler/src/tiers.ts` 的 `chooseTiers`，纯函数）：Smart、Generic、Regional、自定义，见 [分层缓存](docs/guide/tiered-cache.md)。延迟来自节点每分钟测量的、到每个网站默认源站组第一个主源站的 TCP 往返时间（`ReportStatusRequest.tier_latencies` → `tier_latency`，只用 10 分钟内的成功测量）。已选上层在不超过最快者 120% + 5 ms 时保留。结果存于 `tier_selection`（每站一行：拓扑、各节点的上层与原因、测量目标、选定时间）。
4. 每次 `publishRevision` 先在发布锁内 `syncTierSelections`，`loadConfigInput` 再把选择编译为 `NodeConfig.tiered_cache`：上层相同的网站共享一个计划（计划 ID 是各跳的哈希），`Site.tier_plan_id` 指向它；节点列表只给上层填地址；测量目标是所有开启分层的网站的源站（ID 是 `主机:端口` 的哈希）。没有计划与目标时不下发该字段，关闭的集群配置与之前逐字节相同。
5. pg-boss 队列 `tiers.select` 每分钟重新选择有分层网站的集群，上层变化时以 `tier_selection_changed` 发布。全局设置变化时发布跟随全局的网站所在的集群（`tiered_cache_updated`）。
6. 统计：节点上报 `MinuteStats.tier_fetches`（下层按上层的缓存状态，`origin` 为兜底回源）与 `tier_served`（作为上层回答下层），控制台存为分钟、小时、天统计与视图 `traffic_hour_stats` 的 `tier_stats`（`f:<状态>` / `v:<状态>`）。访问日志的 `tier` 字段为 `<节点 ID> <状态>` 或 `origin`。
## 节点扩展

边缘请求路径上通用的签名 Lua 扩展（格式 `edgeweir-node-extension-v1`，Lua API 1，ADR-0071；契约见[节点扩展](docs/reference/extensions.md)）。控制台与节点不认识任何具体扩展，不检查许可证，也不为扩展联系任何人。

1. 信任：运营者添加发布者密钥（Ed25519 公钥 JWK，`extension_key`，kid 为 RFC 7638 指纹），默认没有。安装（`POST /extensions`，base64 扩展包 + 紧凑 JWS）校验归档（严格 ustar、上限、不含链接 / 原生代码 / 字节码）、清单（严格模式）以及发布者一致的受信任密钥的签名，然后保存版本（`extension_version`，字节存在数据库里）。新的 id 默认关闭；为已安装的 id 安装更新版本即切换到该版本。
2. 设置：每个扩展的启用、失败模式与全局配置（`extension`），每个网站的开启与网站配置（`site_extension`），总开关（系统设置 `extensions`）。配置按清单里的 JSON Schema 子集校验，`x-secret` 的值在应答中打码。清单里的规则字段以 `ext.<id>.<name>` 注册到规则引擎，可在请求阶段的规则中使用；仍被规则引用的扩展或版本不能移除。
3. 编译（`packages/config-compiler`）：`NodeConfig.extensions` 按安装顺序列出集群中有启用网站开启的、已启用扩展的当前版本（摘要、大小、签名、签名公钥、失败模式、全局配置、共享字典），以及总开关；各网站列出自己的扩展与网站配置。下发了扩展或规则读取 `ext.*` 时要求 `extensions-v1`；受影响集群有不支持的活动节点时拒绝启用。
4. 节点：agent 按摘要获取缺少的扩展包（`GetExtensionPackage`，mTLS），再次校验（设置了 `--extension-keys` 时还要求密钥在本地文件里），解包到 `<state>/extensions/<sha256>/`，并在 `nginx.conf` 中列出可加载的扩展（init 参数 `extensions`，每个声明的字典一个 `lua_shared_dict ewx_<hex id>_<name>`）。加载集合变化时重载 nginx，设置与网站列表热更新。`--no-extensions` 关闭整个机制。
5. 运行时（`lua/edgeweir/ext.lua`）：每个 worker 把扩展包加载进各自的环境，首次使用时运行 `init`，调用 `access`（访问控制、规则与挑战之前）、`access_late`（之后，CRS、缓存与回源之前）、`header_filter`、`body_filter`（含 HTML 注入）与 `log`，并应答 `/.edgeweir/ext/<id>/…`（静态资源、端点）。钩子在 `pcall` 中按时间预算运行，故障在每个 worker 上熔断；失败模式 `closed` 返回 503 `X-Edgeweir-Error: extension`。
6. 上报：访问日志带 `AccessLog.ext`（日志字段、裁决）以及拦截原因 `extension`、规则 id `ext:<id>`；分钟统计带 `MinuteStats.ext_counters`；心跳按扩展带 `ExtensionStatus`（状态、故障、熔断），控制台按节点显示。

## 区域探针与智能调度

1. 探测方：区域探针（`probe`，`edgeweir-node probe` 以一次性 `probe_token` 经 `EnrollProbe` 注册），或 `node.probe_enabled` 且节点组有区域的节点（`ReportStatus` 响应 `probe=true`）。
2. `GetProbeTargets` 返回每个启用节点的调度地址（`node_ip`：有 `configured` 行时只用它们及其级别，否则 `reported` 的公网地址）× 集群最新 revision 的监听端口，附探测间隔、超时与尝试次数；集群全部活动节点具备 `probe-health-v1` 时 HTTP / HTTPS 监听以健康端点探测，否则只做 TCP。兼任探针的节点不探测自己。
3. `ReportProbeResults` 只接受当前目标，写入 `probe_result`（每个探测方、节点、地址、端口一行，最新值），1 小时未更新的行删除。
4. 每 10 秒（worker 进程内定时器，租约保证同一时间一个进程）与每次探针上报后（每集群每进程至多每 2 秒），每个集群在事务内（advisory lock）求值：先按窗口（3 个探测间隔，至少 15 秒）内的结果更新 `node_address_state`（严格多数的探测方失败持续 `ipDownSeconds` 记为不可达，持续 `ipUpSeconds` 不失败恢复），再对每条 `scheduling_rule` 与节点推进 `scheduling_state`（条件成立起点、动作起点、解除起点）。
5. 地址级别变化发布集群的 DNS revision（原因 `health`）。规则的生效与恢复各发布一个（原因 `scheduling`，`reason_params` 为规则、节点、动作与事件），以系统身份写审计 `scheduling.activate` / `scheduling.recover`，并触发或解除平台告警 `scheduling_action`。发布了 revision 的集群随即写入 DNS。
6. `compileBindingPlan` 以节点的有效级别（最低的可达级别，`backup_ip` 动作至少备 1）、规则的摘除与线路的备用节点组（健康地址少于 `minHealthyIps` 或 `backup_group` 动作）计算每条绑定线路的地址，`all.<域名>` 按解析线路写入。大面积摘除保护按名称、类型与解析线路比较，备用节点组的切换只在清空记录集时计入。

节点指标（`ReportStatusRequest.metrics`，`metrics-v1`）保存在 `node.metrics`，只有最新值；调度把 60 秒前的指标视为缺失。

| 管理操作 | 审计 |
| --- | --- |
| 探针令牌、改名与启停、删除（吊销证书） | `probe.token_create`、`probe.update`、`probe.delete` |
| 探针注册与证书续期 | `probe.enroll`、`probe.certificate_renew`（操作者为探针） |
| 探测设置 | `system.probes_update` |
| 调度地址、兼任探针 | `node.set_addresses`（发布集群 DNS，原因 `manual`）、`node.set_probe` |
| 调度规则 | `scheduling.rule_create`、`scheduling.rule_update`、`scheduling.rule_delete`（停用、删除或改变线路、条件、动作时先结束生效中的动作） |

行为见 [区域探针与智能调度](docs/guide/scheduling.md)。

## 统计、日志与告警

| 模式 | `EDGEWEIR_ANALYTICS` | 访问日志 | 分钟统计 | 图表与告警 |
| --- | --- | --- | --- | --- |
| lite（默认） | `lite` | PostgreSQL `access_log`，按 UTC 日分区 | PostgreSQL | PostgreSQL |
| ClickHouse | `clickhouse` | ClickHouse `access_log` | PostgreSQL，另写副本到 ClickHouse `minute_stats` | PostgreSQL |

访问日志按网站采样，采样率默认 0（关闭）。节点预聚合的分钟统计写入 `node_minute_stats`；worker 汇总到 `node_hour_stats` 与 `node_day_stats`，视图 `traffic_hour_stats` 合并已汇总与待汇总的数据。概览、网站统计与平台概览按 1 小时、6 小时、24 小时、7 天、30 天分桶查询（`date_bin`）；7 天与 30 天读取小时数据。

| 数据 | 保留 |
| --- | --- |
| 访问日志 | 系统设置 `log_retention`：PostgreSQL 1–30 天、ClickHouse 1–90 天，默认 7 天 |
| 节点日志 | 系统设置 `node_log_retention`：1–30 天（默认 7 天），每个节点最多 1,000–100,000 条（默认 10,000） |
| 分钟统计（PostgreSQL 与 ClickHouse） | 7 天 |
| L4 应用的分钟统计 | 7 天 |
| 小时统计 | 90 天 |
| 天统计 | 365 天 |

告警（`alerts.sweep`，每分钟）检测节点离线、节点时钟偏差（最近一次心跳上报的偏差达到告警策略的秒数，与节点离线一样每个节点一条）、证书即将到期、源站不可用与 5xx 过高（CC 防护升级 `cc_mitigation` 由节点事件触发，节点不再报告升级后恢复），生成 `alert_event`，按 `alert_subscription` 生成 `alert_delivery`，经 `alert_channel`（webhook、邮件、钉钉、企业微信或 Telegram）发送；订阅按渠道，覆盖一组网站（`alert_subscription_site`）或全部网站（`all_sites`）；投递时重新检查渠道是否启用与订阅是否仍然有效，「接收所有告警」的渠道接收全部告警。集群告警（配置金丝雀回滚、DNS 大面积摘除被阻止、DNS 对账持续失败 `dns_reconcile_failed`（连续失败 5 分钟，成功或不再需要写入时解除）、调度规则作用于节点 `scheduling_action` 等）由各自的流程触发与解除，集群删除时一并解除，只投递到「接收所有告警」的渠道。访问日志与 AccessKey 的使用见 [访问日志与 AccessKey](docs/guide/access-logs.md)。

## 后台任务

| 队列 | 调度 | 内容 |
| --- | --- | --- |
| `alerts.sweep` | 每分钟 | 告警检测与投递 |
| `mitigation.evaluate` | 每分钟（启动时先投递一次） | 评估各网站的自动缓解：节点的 CC 级别达到阈值时开启该站的 Under Attack，级别持续低于阈值满设定时间后关闭；状态与到期时间都在 `site_auto_mitigation`，重启或重复投递只会重新评估 |
| `development-mode.expire` | 每分钟（启动时先投递一次） | 关闭截止时间已过的开发模式（`site.development_mode_until`）：清空、发布并以系统身份审计；节点在截止时刻已自行恢复缓存，重启或重复投递只会再检查一次 |
| `rollouts.evaluate` | 每分钟 | 求值进行中的配置金丝雀：推进、等待推进或回滚（金丝雀节点的心跳也触发求值） |
| `dns.reconcile` | 每分钟 | 删除到期的旧 CNAME 前缀并发布受影响集群的 DNS；DNS 调度发布与外部记录维护 |
| `traffic.rollup` | 每分钟 | 流量汇总与清理（含 L4 应用的分钟统计）、用量汇总与保留期清理（随后评估各网站的用量保护，告警有变化时立即触发一次告警扫描）、访问日志分区维护、升级任务到期；一项失败不影响其他各项 |
| `certificates.sweep` | 每分钟 | 证书签发与续期 |
| `certificates.batch` | 每分钟 | 首次签发与绑定后的握手核实 |
| `certificates.ari` | 每分钟 | 独立查询到期的续期窗口 |
| `tiers.select` | 每分钟 | 重新选择分层缓存的上层，变化时发布 |
| `maintenance.recompile` | 启动时；`system_setting` 的 `config_recompiled` 与当前标记一致时跳过 | 升级改变了已存数据的编译结果时，为每个集群重新发布一次 revision |
| `maintenance.check-certificates` | 启动时 | 检查尚未标记的已上传证书，把节点无法加载的（EC 密钥使用显式曲线参数）标记为错误 |
| `maintenance.link-acme-accounts` | 启动时 | 为证书补上签发所用的 ACME 账户；环境变量时代签发的证书记为自定义 ACME 目录 |
| `maintenance.prune-revisions` | 每小时第 17 分 | 删除超出保留数量的 revision 与 DNS 版本 |
| `maintenance.prune-idempotency-keys` | 每小时第 29 分 | 删除过期（超过 24 小时）的幂等键 |
| `maintenance.diagnostics` | 每分钟及启动时 | 删除到期结果，中断且超时的任务标为未知，不重放 |
| `maintenance.expire-cache-tasks` | 每小时第 43 分 | 把超期未完成的刷新预热交付记为失败；删除 90 天前的任务（节点仍需补发的刷新保留） |
| `maintenance.prune-oauth` | 每小时第 47 分 | 删除过期的 MCP 访问令牌、过期或撤销超过 1 天的刷新令牌，以及 30 天内无人授权的 OAuth 客户端 |
| `maintenance.expire-enrollment-tokens` | 每 30 分钟 | 删除过期或使用超过 7 天的注册 token |
| `maintenance.prune-bans` | 每 10 分钟 | 删除到期超过一小时的封禁 |
| `maintenance.rotate-challenge-keys` | 每小时第 11 分 | 轮换满一天的挑战密钥 |
| `maintenance.rotate-session-ticket-keys` | 每小时第 13 分 | 轮换满 12 小时的 TLS 会话票据密钥 |
| `maintenance.rotate-origin-client-certificates` | 每小时第 19 分 | 为剩余不足 30 天的集群签发新的回源客户端证书，删除过期 7 天的 |
| `maintenance.prune-security-events` | 每小时第 37 分 | 删除超过保留天数的安全事件 |
| `maintenance.prune-node-logs` | 启动时，之后每 10 分钟 | 删除超过保留天数的节点日志，以及每个节点超出条数上限的最旧条目；debug 日志拉取同样按天数删除，每个节点保留最近 10 次 |
| 调度求值（进程内定时器，不是 pg-boss 队列） | 每 10 秒；同一时间一个进程（租约），上一次未完成时跳过 | 探针判定的地址可达性与智能调度规则，见 [区域探针与智能调度](#区域探针与智能调度) |

## 数据模型

表定义在 `packages/db/src/schema`；迁移为 drizzle-kit 生成的纯 SQL，位于 `packages/db/migrations`，控制台启动时执行（见 [启动顺序](#启动顺序)）。

### 账号与身份

| 表 | 内容 |
| --- | --- |
| `user` | 唯一的运营者账号，由初始化向导创建 |
| `session` | 登录会话 |
| `account` | 登录凭据（密码哈希） |
| `verification` | better-auth 验证记录 |
| `two_factor` | TOTP 密钥与备用码 |
| `passkey` | passkey 公钥 |
| `apikey` | AccessKey：哈希、权限、启用状态 |
| `oauth_client` | MCP 的 OAuth 客户端：动态注册或由客户端元数据文档解析（`client_discovery_id`），重定向 URI 与 scope |
| `oauth_resource`、`oauth_client_resource` | OAuth 资源（`<控制台地址>/mcp`）与客户端到资源的绑定（better-auth 的表结构） |
| `oauth_consent` | 授权：运营者为客户端批准的 scope，`last_used_at` 为最近一次 `/mcp` 请求 |
| `oauth_access_token`、`oauth_refresh_token` | 不透明访问令牌与刷新令牌，只存 SHA-256；绑定资源、会话与刷新令牌，刷新时轮换 |
| `oauth_client_assertion` | 已用过的 `private_key_jwt` 断言 id（防重放） |
| `service_account` | 服务账号：名称、scope、启用状态（不能登录） |
| `service_account_key` | 服务账号 key 的 SHA-256、前缀、最后使用与吊销时间 |
| `key_network_policy` | 按密钥类型与 ID 保存当前允许网段、策略版本与分原因最近拒绝时间。 |
| `idempotency_key` | `/api/v1` 写请求的幂等键：调用方、方法、路径、请求体哈希与最终响应，保留 24 小时 |
| `rate_limit` | 认证接口限速计数 |

### 基础设施

| 表 | 内容 |
| --- | --- |
| `region` | 区域字典 |
| `cluster` | 集群：共享一条 revision 序列的节点集合；附加监听端口、访客 IP、未知域名设置（`unknown_hosts`）与默认网站（`default_site_id`，删除网站时置空） |
| `node_group` | 节点组，可关联区域 |
| `node` | 节点：状态、能力清单、证书序列号与指纹（续期后还有被替换证书的序列号）、最近心跳与其连接的源地址、最近一次证书被拒绝的原因、最近上报的封禁状态、各网站的 CC 级别与主机指标、是否兼任探针、最近上报的时钟偏差与上报时间 |
| `node_ip` | 节点的 IP 地址：节点上报的（`reported`）与运营者配置的调度地址（`configured`，级别 0 主、1 备 1、2 备 2） |
| `node_address_state` | 调度地址的探针可达性：失败起点、不可达标记、恢复起点 |
| `probe` | 区域探针：名称、区域、启用、证书序列号与到期、最后在线、版本 |
| `probe_token` | 探针注册 token 的 SHA-256、前缀、名称、区域、到期与使用状态 |
| `probe_result` | 每个探测者（探针或兼任探针的节点）对每个节点地址与端口的最新结果：发送、丢失、延迟、错误码 |
| `enrollment_token` | 注册 token 的 SHA-256 与使用状态 |
| `node_certificate_revocation` | 删除节点时吊销的证书序列号 |
| `pki_authority` | 内部 CA（节点通道、回源客户端、Origin CA），私钥信封加密；Origin CA 的当前 CRL |
| `system_setting` | 平台键值设置：setup token、会话 secret 的 HMAC 校验值、源站允许清单、SMTP、节点发布源、告警策略、封禁、平台防护与 CC 模板、平台错误页、一次性迁移标记 |
| `audit_log` | 管理操作审计 |

### 网站与配置

| 表 | 内容 |
| --- | --- |
| `site` | 网站：所属集群、启用状态、缓存键、分片、Cache-Tag 转发、WebSocket、证书、TLS 设置、缓存代际号、日志采样率、错误页是否拦截源站错误与保存时间、开发模式截止时间、API 安全策略 |
| `site_domain` | 网站域名：名称与写法（`kind`：精确、泛域名、后缀、正则），同一写法的同一名称全局唯一 |
| `site_star` | 用户星标 |
| `hidden_cards` | 用户在概览与网站统计中隐藏的卡片 |
| `tag` | 网站标签：名称（1–32 字符）与 `key`（NFC 后小写，唯一，不区分大小写去重）；只在控制台使用，不下发节点 |
| `site_template`、`site_template_version` | 本机模板目录、归档状态与只追加的可移植快照。保存版本不发布站点。 |
| `site_template_run`、`site_template_item` | 按调用方隔离请求 ID、绑定、原值和结果。每组最多十站，逐站设保存点，回执随集群发布一同提交。撤回时比较改动部件的原值、应用值和当前值。 |
| `site_tag` | 网站与标签（每个网站最多 10 个） |
| `origin_pool` | 源站池：超时、keepalive、失败阈值、回源 TLS 校验、回源 HTTP 版本与 gRPC、流式策略、主动健康检查与会话保持（关闭时保留设置） |
| `origin` | 源站、所属的源站组（空为默认组）与回源 PROXY protocol 版本 |
| `origin_credential` | S3 源站密钥，信封加密 |
| `site_secret` | 网站的其他密钥（PURGE 方法的密钥），信封加密，只经节点通道下发 |
| `site_auth_rule` | 网站的访问鉴权规则（最多 16 条，有序）；Basic 用户哈希与 URL 鉴权密钥信封加密在同一行，只经节点通道下发 |
| `cache_rule` | 缓存规则：条件表达式与名单引用、状态码与大小条件、动作、边缘与浏览器 TTL |
| `edge_rule` | 网站规则或全局规则：阶段、表达式、动作、名单引用 |
| `edge_rule_version` | 规则的版本：每次保存新增、修改或删除一条规则时的完整快照、操作者与来源（界面、API、恢复、复制设置、初始），每条规则保留最近 50 版、每个网站与全局各保留最近删除的 100 条规则 |
| `bulk_redirect` | 网站的批量重定向：来源（路径或域名加路径，网站内唯一）、目标、状态码、是否保留查询串、顺序 |
| `cluster_port_pool` | 集群的四层端口池：协议（TCP、UDP、两者）与端口区间（1024–65535，同协议不重叠） |
| `l4_app` | 四层应用：所属集群、名称、协议、端口（集群、协议、端口唯一）、启用、PROXY protocol（接受、发往源站的版本）、被动健康检查、连接与空闲超时、放行与拦截名单引用、并发与新建速率上限 |
| `l4_origin` | 四层应用的源站：地址、端口、权重、备用、顺序 |
| `ip_list` | IP 名单（规范化 CIDR，名称唯一）；`allow` / `block` 名单对所有网站生效 |
| `ip_ban` | 动态封禁：范围（平台 / 网站）、规范化 CIDR、原因码、来源（手动 / 自动，自动带来源节点与触发条件）、到期与解封时间、序号 `seq`（序列 `ip_ban_seq`）、是否下发 |
| `site_protection` | 网站防护：Under Attack 与挑战类型、通行凭证有效期、PoW 难度、CC 策略（跟随模板或自定义）、JA4 日志；没有行即默认值 |
| `site_waf` | 网站的 OWASP CRS：模式（关闭 / 仅检测 / 拦截）、paranoia level、异常分数阈值、排除的规则 id、请求体检查上限；没有行即关闭 |
| `site_error_page` | 网站错误页：每个状态码（403、429、502、503、504）一个模板 |
| `challenge_key` | 集群的挑战密钥（`next`、`current`、`previous`），密钥信封加密 |
| `site_certificate` | 网站的其他证书（位置 1–3，第一张在 `site.certificate_id`）；证书被引用时不能删除 |
| `session_ticket_key` | 集群的 TLS 会话票据密钥（`next`、`current`、`previous`），密钥信封加密，第一次被取用时生成 |
| `config_revision` | 每个集群的 revision：序号、内容哈希、二进制 IR、原因码 |
| `node_config_status` | 节点应用回执与心跳，含回执验证标记 |
| `cluster_rollout` | 集群的配置金丝雀：策略（开关、观察窗口、自动推进、5xx 阈值）与当前发布（稳定版本、候选版本、窗口、结果） |
| `extension_key` | 节点扩展的受信任发布者密钥：kid（RFC 7638 指纹）、发布者、公钥 `x`、备注 |
| `extension` | 已安装的节点扩展：当前版本、启用、失败模式、全局配置 |
| `extension_version` | 扩展上传的各版本：扩展包字节、SHA-256（唯一）、大小、签名、签名 kid、清单 |
| `extension_node_setting` | 节点作用范围扩展的监听器绑定与目标集群，独立于网站配置 |
| `site_extension` | 网站的扩展：开启与网站配置 |
| `cache_guard` | 按网站和扩展保存只读缓存请求标记、策略代次与激活状态，扩展停用后仍保留保护记录 |

### 证书、DNS 与域名

| 表 | 内容 |
| --- | --- |
| `certificate` | 证书链、指纹、到期与续期状态、签发所用的 ACME 账户；私钥与申请时的 EAB 密钥信封加密 |
| `acme_account` | ACME 账户（按目录、EAB key id、邮箱共用），账户密钥信封加密 |
| `acme_challenge` | 短期公开的 HTTP-01 响应 |
| `dns_credential` | ACME DNS-01 使用的 DNS 服务商凭据与区域，信封加密 |
| `dns_challenge_lease` | DNS-01 TXT 记录的清理责任 |
| `platform_dns_provider` | DNS 调度的服务商账号与区域，凭据信封加密 |
| `dns_binding` | 集群的 DNS 绑定：模式、服务商账号、集群域名、TTL、线路（节点组、解析线路、有序备用节点组、最少健康 IP 数）、期望 / 已应用的 DNS revision、对账连续失败的起始时间 |
| `dns_revision` | 集群的 DNS revision：绑定设置、记录集（含解析线路）、托管名称、状态、原因码与参数 |
| `scheduling_rule` | 集群的智能调度规则：可选线路、条件（指标、聚合、比较、阈值、持续时间、区域）、and / or、动作、保持与恢复时间 |
| `scheduling_state` | 每条规则对每个节点的状态：各条件成立起点、动作起点、解除起点 |
| `dns_managed_name` | 已登记的托管 DNS 名称及所属集群 |
| `dns_lease` | DNS 工作的租约（集群绑定、DNS-01 凭据），同一时间只有一个进程处理同一绑定或凭据 |
| `cname_retired` | 网站或 L4 应用修改 CNAME 前缀后保留 24 小时的旧前缀：所属集群、网站或应用、前缀（全局唯一）、到期时间 |
| `origin_client_certificate` | 集群的回源客户端证书：证书链、指纹、序列号、有效期，私钥信封加密 |
| `origin_certificate` | Origin CA 签发的源站证书：主机名、密钥类型、来源、序列号、有效期、吊销时间（不含私钥） |

### 统计、日志、任务与告警

| 表 | 内容 |
| --- | --- |
| `node_minute_stats` | 按节点、网站、分钟的流量统计，含 Top URL、Top IP、命中的 CRS 规则与统计维度（国家、运营商、来源、终端、协议、拦截原因、挑战） |
| `asn_name` | 节点上报的 AS 号与名称（统计维度的运营商名称） |
| `node_hour_stats` | 小时汇总 |
| `node_day_stats` | 天汇总 |
| `stats_rollup_dirty` | 待重新汇总的时间桶（小时、天、用量窗口） |
| `node_stats_cursor` | 每个节点统计批次的序号高水位与统计水位（`complete_until`） |
| `l4_minute_stats` | 按节点、四层应用、分钟的统计：新建与拒绝的连接、并发峰值、入 / 出字节，保留 7 天 |
| `site_usage` | 按网站、UTC 5 分钟窗口的可复算用量（请求数、出站与入站字节，十进制精确值）、修订号与全局序号 `seq`（序列 `site_usage_seq`） |
| `site_usage_guard` | 网站的用量保护：周期（自然日 / 月）与时区、发送流量 / 请求数 / 带宽上限、预警阈值、动作与恢复方式，以及 worker 维护的本周期状态（达到预警 / 上限的指标、带宽峰值、由它施加的动作、手动恢复后暂停到何时、动作发布失败的错误码） |
| `site_auto_mitigation` | 网站的自动缓解：开关、触发级别、持续分钟数，以及 worker 维护的状态（开启时间、到期时间、触发级别、运营者接管后的暂停、最近一次失败的错误码）；没有记录即关闭 |
| `access_log` | 采样与强制记录的访问日志（请求 id、User-Agent、Referer、协议、地区、回源、拦截原因与规则；网站开启时含 JA4、查询字符串、指定请求头与直连对端地址；命中的 CRS 规则与是否拦截、API 安全检查结果），按 UTC 日分区，保留期由系统设置决定 |
| `site_api_endpoint` | 网站采样发现的 API 端点，按站点、方法与模板唯一。保存来源、确认状态、首次与最近时间、采样请求数与违规数 |
| `security_event` | 节点上报的 CC 防护事件：级别变化、路径升降级、自动封禁，带当时的 Top IP 与 Top 路径 |
| `node_log_cursor` | 每个节点访问日志批次的序号高水位 |
| `node_log_entry` | 节点的警告、错误与白名单事件（时间、级别、来源、组件、消息、结构化字段、折叠条数、是否截断、事件），`kind = dropped` 的行记录节点丢弃的条数；按（节点、批次、序号）去重 |
| `node_log_entry_cursor` | 每个节点 `ReportNodeLogs` 批次的序号高水位 |
| `node_debug_log` | 节点 debug 日志的拉取：筛选条件、状态（等待、已下发、成功、失败）、期限与租约、上传的条目（jsonb）；每个节点同时只有一次未完成，保留最近 10 次 |
| `origin_health` | 节点上报的源站健康状态与错误码，被动检查与主动检查各一行 |
| `cache_task` | 刷新预热任务 |
| `cache_task_node` | 任务在每个节点上的交付与结果 |
| `node_upgrade` | 节点升级任务 |
| `node_upgrade_delivery` | 升级在每个节点上的阶段、状态、期限与健康观察 |
| `alert_channel` | 告警渠道，配置信封加密 |
| `alert_subscription` | 每个渠道一条订阅：告警种类，全部网站或一组网站 |
| `alert_subscription_site` | 订阅覆盖的网站（网站删除时移除） |
| `alert_state` | 告警当前状态（网站告警与平台告警） |
| `alert_event` | 告警事件，带顺序号 |
| `alert_delivery` | 事件在渠道上的投递与重试 |

视图 `traffic_hour_stats` 合并小时汇总与尚未汇总的分钟数据，不重复计数。

### 迁移

| 迁移 | 变更 |
| --- | --- |
| `0000_init` | 初始 schema：better-auth 表、集群、节点组、节点、注册 token、网站、域名、源站池、源站、缓存规则、revision、节点状态、分钟统计、内部 CA、审计日志 |
| `0001_m1` | `region`、`organization_settings`、`system_setting`、`node_certificate_revocation`；revision 原因码；审计的操作者与目标名称；节点组关联区域 |
| `0002_site_star` | `site_star` |
| `0003_m2` | `origin_credential`、`origin_health`、`cache_task`、`cache_task_node`；源站池超时、keepalive 与 TLS 校验；缓存规则扩展；网站缓存键、分片与 WebSocket |
| `0004_wrapup_auth` | `rate_limit` |
| `0005_wrapup_console` | 缓存规则 `cache_authorized`；任务来源；任务与源站健康的错误码 |
| `0006_m3_certificates` | `certificate`、`dns_credential`、`acme_challenge`；节点能力清单；网站证书与 TLS 设置 |
| `0007_m3_challenge_attempts` | `acme_challenge.operation_started_at` |
| `0008_m3_dns_cleanup` | `dns_challenge_lease` |
| `0009_m4_rules` | `edge_rule`、`ip_list` |
| `0010_m5_stats` | `node_stats_cursor`、`node_hour_stats`、`node_day_stats`、`stats_rollup_dirty`、视图 `traffic_hour_stats`；分钟统计的 Top URL 与 Top IP |
| `0011_m5_domain_ownership` | `domain_ownership`；`site_domain.verified` |
| `0012_m5_dns` | `platform_dns_provider`、`dns_state`、`dns_revision`、`dns_managed_name` |
| `0013_m5_dns_managed_names` | `dns_revision.managed_names` |
| `0014_m5_alerts` | `alert_channel`、`alert_subscription`、`alert_state`、`alert_event`、`alert_delivery` |
| `0015_m5_alert_order` | `alert_event.ordinal` |
| `0016_m5_alert_privacy_default` | `alert_channel.platform` 默认为 `false`（平台全量通知默认关闭） |
| `0017_m6_logs` | `access_log`、`node_log_cursor`；`site.log_sample_rate` |
| `0018_retain_node_traffic` | 流量统计表去掉对 `node` 的外键；删除节点保留网站统计 |
| `0019_m6_upgrades` | `node_upgrade`、`node_upgrade_delivery` |
| `0020_m6_upgrade_health` | `node_upgrade_delivery.healthy_since` |
| `0021_authenticated_revision_floor` | `node_config_status.revision_receipt_verified` |
| `0022_bound_traffic_counters` | 既有流量计数截断到 0 至 2^53−1 |
| `0023_p0_site_state` | 网站的四个状态列（`0034` 删除） |
| `0024_p0_organization_limits` | `organization_limit` |
| `0025_p0_service_accounts` | `service_account`、`service_account_key`、`idempotency_key`；`invitation.inviter_id` 可空，新增 `inviter_service_account_id` |
| `0026_p0_usage` | `site_usage`、序列 `site_usage_seq`、`node_stats_cursor.complete_until`；为已有分钟统计标记用量窗口 |
| `0027_p0_config_canary` | `cluster_rollout`；`alert_event.site_id`、`alert_state.site_id` 可空（平台告警） |
| `0028_g1_dynamic_bans` | `ip_ban`、序列 `ip_ban_seq`；`node.ban_status`；`organization_limit.max_bans` |
| `0029_g2_challenges` | `site_protection`、`challenge_key`、`security_event`；`node.security_state`；`access_log.ja4` |
| `0030_g3_waf` | `site_waf`；分钟、小时、天统计与视图 `traffic_hour_stats` 的 `waf_rules`；`access_log.waf_rule_ids`、`waf_blocked` |
| `0031_g4_cache_origins_error_pages` | `site_error_page`；`origin_pool.active_health_check`、`session_affinity`；`site.keep_cache_tag`、`intercept_origin_errors`、`error_pages_updated_at`；`origin_health.source`（进入主键，已有行为被动检查）；`access_log.request_id` |
| `0032_g5_rules` | `bulk_redirect`；`origin.group_name`；`cache_rule.browser_ttl_seconds`、`list_ids`；已有缓存规则的结构化条件改写为等价表达式并清空结构化列 |
| `0033_domains_without_ownership` | 删除 `domain_ownership` 与 `site_domain.verified`；重名的待验证域名只保留一条；`site_domain (name, wildcard)` 全局唯一 |
| `0034_sites_without_suspension` | 删除 `0023` 的网站状态列，由它们下线的网站改为停用；服务账号去掉对应的 scope |
| `0035_without_organization_limits` | 删除 `organization_limit`；服务账号去掉 `limits:read`、`limits:write` |
| `0036_single_operator` | 只保留最早且未停用的平台管理员账号（其余账号的告警订阅合并给它）；IP 名单名称全局唯一（重名的组织名单加后缀并改写其规则），原组织名单改为 collection；删除 `organization`、`member`、`invitation`、`organization_settings` 与各表的 `organization_id`、`session.active_organization_id`、`alert_channel.available_to_tenants`；服务账号去掉组织相关 scope |
| `0037_dns_cluster_bindings` | `dns_binding`、`dns_lease`；`dns_revision.cluster_id`、`dns_managed_name.cluster_id`；DNS 调度策略转换为各集群的绑定，删除 `dns_state` |
| `0038_certificate_chains` | 证书链里混入的非证书 PEM 块（例如私钥）删除 |
| `0039_certificate_accounts` | `acme_account`；`certificate.renewal_info_at` |
| `0040_node_lifecycle` | `node.previous_cert_serial`；`node_upgrade_delivery.deadline_at`（已下发的投递沿用创建后 30 分钟的期限） |
| `0041_g6_probes_scheduling` | `probe`、`probe_token`、`probe_result`、`node_address_state`、`scheduling_rule`、`scheduling_state`；`node.metrics`、`node.probe_enabled`；`node_ip.source` 与 `level`（唯一键改为节点、来源、地址）；`dns_revision.reason_params` |
| `0042_g7_layer4` | `cluster_port_pool`、`l4_app`、`l4_origin`、`l4_minute_stats` |
| `0043_stats_marker_generation` | `stats_rollup_dirty.generation`（汇总只清除读到的那一代标记） |
| `0044_node_offline_per_node` | 删除按网站记录的「节点离线」告警状态（改为每个节点一条） |
| `0045_rollout_policy_updated_at` | `cluster_rollout.policy_updated_at`（金丝雀策略自身的版本，已有行取 `updated_at`） |
| `0046_dns_error_params` | `dns_revision.last_error_params`（失败代码的参数，如冲突的 DNS 名称） |
| `0047_alert_subscription_sites` | `alert_subscription_site`、`alert_subscription.all_sites`；删除 `alert_subscription.site_id`，唯一键改为账户与渠道；同一渠道的订阅合并为一条（有启用的订阅时取启用订阅的网站与告警种类，否则取全部） |
| `0048_rule_log_stats` | 分钟、小时、天统计与视图 `traffic_hour_stats` 的 `logged_rules`（「记录」规则的命中） |
| `0049_dns_lease_attempts` | `dns_challenge_lease.attempts`（TXT 记录清理失败的次数，用于退避重试） |
| `0050_node_remote_address` | `node.remote_address`（节点注册与最近一次心跳连接的源地址） |
| `0051_node_last_auth_error` | `node.last_auth_error`、`last_auth_error_at`（节点通道最近一次拒绝该节点自己的证书的原因，如 `CERT_HAS_EXPIRED`） |
| `0052_retention_indexes` | 索引：`alert_event (occurred_at, ordinal)`；`security_event (received_at)`，只含高于正常的网站级别事件；`cache_task_node (node_id)`，只含未补发的失败与跳过交付 |
| `0053_origin_protocol` | `origin_pool.protocol`（回源 HTTP 版本，`http1` 或 `http2`）、`origin_pool.grpc`（gRPC 经 HTTP/2 端到端转发） |
| `0054_edge_ports` | `cluster.extra_http_ports`、`cluster.extra_https_ports`（80 / 443 之外的监听端口）、`cluster.client_ip`（访客 IP 来源，jsonb，null 为直连）；`site.http_ports`、`site.https_ports`（网站绑定的端口，默认 80 / 443）；`l4_app.port_end`（端口段）、`l4_app.origin_port_mode`（`fixed` / `same`）、`l4_app.certificate_id`、`l4_app.tls_minimum_version`（TLS 卸载） |
| `0055_site_content` | `site_secret`；`cluster.cache_max_size_gb`、`cluster.cache_inactive_days`（缓存区）；`node.cache_max_size_gb`（节点容量覆盖）、`node.cache_usage`（上报的用量）；`site.hide_x_cache`、`site.purge_method`、`site.maintenance`、`site.maintenance_updated_at`、`site.charset`、`site.request_body_limit`；`origin_pool.tries`、`origin_pool.status_retry`；`cache_rule.cache_set_cookie`；`site_error_page.redirect_url`、`site_error_page.response_status` |
| `0056_domain_forms_cname_prefix` | `site_domain.kind` 取代 `wildcard`，唯一索引改为 `(name, kind)`；`site.cname_prefix`、`l4_app.cname_prefix`（已有行为其 ID，CNAME 不变）；`cname_retired`；`cluster.unknown_hosts`、`cluster.default_site_id` |
| `0057_g11_certificates_sessions` | `site_certificate`、`session_ticket_key`；`certificate.acme_account_id` |
| `0058_g12_access_auth` | `site_auth_rule`；`site.auth_updated_at`；`node_minute_stats`、`node_hour_stats`、`node_day_stats` 的 `auth_failures`（`traffic_hour_stats` 视图随之重建） |
| `0059_g13_access_control` | `site.access_control`、`site.block_list_ids`、`site.allow_list_ids`、`site.access_control_updated_at` |
| `0060_g14_waf_actions` | `site.rules_body_limit`；`site_waf.exclusions`（替换 `excluded_rule_ids`，原有的整站排除迁移为一个不带路径的条目）；`site_protection` 的 `allow_verified_bots`、`challenge_text`、`failure_ban_enabled`、`failure_threshold`、`failure_ban_seconds`；`access_log.rule_ids`；`ip_ban_auto_uq` 改为按（节点、网站、CIDR、来源）唯一，包含来源 `rule` |
| `0061_g16_access_logs_stats` | `asn_name`；分钟、小时、天统计与视图 `traffic_hour_stats` 的统计维度（`country_requests`、`country_bytes`、`asns`、`referers`、`browsers`、`oses`、`devices`、`http_versions`、`tls_versions`、`block_reasons`、`challenges_issued`、`challenges_passed`）；`site.log_blocked`、`log_query`、`log_headers`、`log_peer`；`access_log` 的 User-Agent、Referer、协议、地区、回源、拦截原因与可选字段等列 |
| `0062_g17_site_tags` | `tag`、`site_tag` |
| `0063_g18_image_convert` | `site.image_convert`；分钟、小时、天统计与视图 `traffic_hour_stats` 的 `image_bytes_saved` |
| `0064_hidden_cards` | `hidden_cards` |
| `0065_cache_rule_respect_default` | `cache_rule.origin_cache_control` 的默认值改为 `respect` |
| `0066_auth_identity_headers` | `site.auth_identity_headers`（按现有鉴权规则回填，含停用的） |
| `0067_node_certificate_failures` | `node_config_status.certificate_failures`（节点上报无法加载的证书） |
| `0068_node_channel_status` | `node.channel`、`probe.channel`（节点与探针在用的节点通道地址、备用地址、切换失败原因，以及控制台看到的 TLS 服务器名与是否经 WebSocket 入口） |
| `0069_site_usage_guard` | `site_usage_guard`；`site_usage` 按网站与窗口的索引 |
| `0070_node_logs` | `node_log_entry`、`node_log_entry_cursor` |
| `0071_origin_protection` | `origin_client_certificate`、`origin_certificate`；`origin_pool.tls_trust`、`origin_pool.client_certificate`、`pki_authority.crl_pem` |
| `0072_site_auto_mitigation` | `site_auto_mitigation` |
| `0073_origin_stats` | 分钟、小时、天统计与视图 `traffic_hour_stats` 的 `origin_stats`（按源站的回源计数） |
| `0074_node_clock_dns_failures` | `node.clock_offset_ms`、`node.clock_measured_at`（节点时钟偏差）；`dns_binding.failing_since`（对账连续失败的起始时间） |
| `0075_alert_channel_send_times` | `alert_channel.send_times`（按渠道的发送频率限制） |
| `0076_rule_versions` | `edge_rule_version`（规则版本历史），并为已有规则写入初始版本 |
| `0077_node_debug_log` | `node_debug_log`（节点 debug 日志的拉取） |
| `0078_greylist_connection_limits` | `ip_ban.action`、`challenge`、`rate_limit_requests`、`rate_limit_window_seconds`（灰名单条目，唯一索引按封禁 / 灰名单分开）；`cluster.connection_limits`（内核连接数限制） |
| `0079_origin_proxy_protocol` | `origin.proxy_protocol_version`（回源连接发送的 PROXY protocol 版本，0 为不发送） |
| `0080_origin_ca_rotation` | `pki_authority.kind`、`status`、`generation`（CA 轮换；`(kind, status)` 唯一，已有行的 kind 取 ID）；`origin_certificate.authority_id`、`origin_client_certificate.authority_id`（签发它的 CA） |
| `0081_node_location` | `node.location`（节点用自己的 GeoIP 库查出的公网地址位置：国家、一级行政区、City MMDB 的经纬度） |
| `0082_node_key_decommission` | `node.key_sha256`（证书公钥 SPKI 的 SHA-256，唯一；同一密钥再次注册得到同一节点）、`machine_id`（主机 machine-id 摘要，只作提示）、`decommission_requested_at`、`decommission_task_id`、`decommission_error`（无 SSH 退役，ADR-0067） |
| `0083_site_development_mode` | `site.development_mode_until`（开发模式的截止时间，关闭时为空） |
| `0084_external_probe_sources` | `external_probe_source`、`external_probe_mapping`、`external_probe_observation`（外部探测源、监控项与节点的映射、各探测点的最近结果，ADR-0069）；`cluster.probe_mode`（集群自己的判定方式，空为跟随全局） |
| `0085_markdown_agents` | `site.markdown`（面向代理的 Markdown）；分钟、小时、天统计与视图 `traffic_hour_stats` 的 `markdown_responses` |
| `0086_challenges_v3` | `challenge_provider`（全局与网站的第三方验证码服务商，密钥信封加密）；`site_protection.interactive_provider`；分钟、小时、天统计与视图 `traffic_hour_stats` 的 `challenge_outcomes` |
| `0087_ai_crawl_control` | `site_ai_crawl`（网站的 AI 爬虫动作、托管 robots.txt、按抓取付费，ADR-0070）；`access_log.crawler`、`crawler_verification`、`crawler_charged_micros`；分钟、小时、天统计与视图 `traffic_hour_stats` 的 `crawler_stats`、`crawler_paths` |
| `0088_tiered_cache` | `site.tiered_cache`；`tier_latency`、`tier_selection`；`access_log.tier`；分钟、小时、天统计与视图 `traffic_hour_stats` 的 `tier_stats` |
| `0089_node_extensions` | `extension_key`、`extension`、`extension_version`、`site_extension`（节点扩展）；`node.extension_status`（节点上报的各扩展状态） |
| `0090_extension_secrets_data` | `extension.secret_envelope`、`extension.secret_version`（控制台生成的扩展密钥）；`site_extension_data`（扩展的网站数据项） |
| `0091_oauth_mcp` | MCP 的 OAuth 授权服务器：`oauth_client`、`oauth_resource`、`oauth_client_resource`、`oauth_consent`、`oauth_access_token`、`oauth_refresh_token`、`oauth_client_assertion` |
| `0092_right_agent_brand` | `extension_node_setting`：节点扩展监听器与目标集群设置 |
| `0093_ordinary_randall_flagg` | `site_usage.resource_kind` 区分网站和四层用量，回填四层历史；`node.traffic_limit` 持久化网卡流量限额 |
| `0094_origin_certificate_idempotency` | 清除源站证书签发的历史幂等响应缓存，移除其中只应显示一次的私钥；不变更表结构 |
| `0095_natural_squirrel_girl` | `site_api_endpoint`；`site.api_security` 保存网站策略，`access_log.api_security` 保存有界检查结果 |
| `0096_careful_gabe_jones` | `node_minute_stats.ext_counters` 保存节点按分钟上报的扩展计数 |
| `0097_marvelous_puck` | 新增 `cache_guard`，约束同一网站的请求头和标记组合唯一 |
| `0098_next_sabra` | `site_diagnostic` 保存诊断证据、有效期与目标快照。删除网站或域名绑定时级联删除。 |
| `0099_talented_spencer_smythe` | 可空的 `site_waf.category_policy` 保存目录版本及分类覆盖 |
| `0100_numerous_polaris` | `origin_pool.stream_policies` 保存按主机、路径与方法匹配的流式策略，默认空数组 |
| `0101_spotty_switch` | 新增 `key_network_policy`，不修改旧密钥和 Better Auth 表结构 |
| `0102_strange_ink` | 网站 JA3 记录与统计开关、访问日志的可空指纹与状态、按站点保留的有界指纹排名和状态计数 |
| `0103_bored_zaran` | `challenge_provider` 新增 `builtin_kind` 和 `alternative`。本地新题型要求 `challenge-v4`，仅用 `ChallengeProvider` 字段 9 和 10 指定题型与备用方式，不带凭据。默认图片仍省略 `SiteProtection.interactive` |
| `0104_rapid_doctor_octopus` | 新增站点模板、版本、任务和逐站回执表，不改现有站点记录。 |
| `0105_complex_smasher` | 增加集群四层中继池、应用来源和带宽策略、中继配置及独立的分钟诊断计数 |
| `0106_slippery_pet_avengers` | 新增可空 `origin.obs` 元数据和 `origin.obs_secret_envelope` 密文。AK、SK 和临时令牌绑定源站行、站点和目标。`Origin.obs` 使用字段 12，`OriginCredential.security_token` 使用字段 5。 |
| `0107_chilly_lily_hollister` | 分层有向探测任务、分族窗口样本与站点决策状态 |
| `0108_daffy_nuke` | 站点策略与成员代次 `defense_policy`、按节点去重的五秒子桶 `defense_bucket`、兼作事务发件箱的决策与回执 `defense_event` |
| `0109_many_robin_chapel` | `certificate_batch`, `certificate_batch_item`, `certificate_budget`, `certificate.order_envelope` |

## 构建产物

| 步骤 | 输出 |
| --- | --- |
| `vite build` | `apps/console/dist/web`（SPA） |
| `node scripts/build-server.mjs`（esbuild） | `apps/console/dist/server/main.js`：服务端与全部依赖打成单个 ESM 文件；`dist/server/recover.js`：找回账户命令，同样自带全部依赖，不带 source map；复制 `install/` 到 `dist/server/install`，迁移到 `dist/migrations` |
| Dockerfile 阶段 `certd` | `golang:1.27.2-alpine` 在构建机的平台上交叉编译 `edgeweir-certd`（`$BUILDPLATFORM`，不经 QEMU） |
| Dockerfile 阶段 `build` | `node:24.22.1-alpine`、pnpm 12.6.0 在构建机的平台上构建控制台一次，产物（JavaScript 与静态资源）供各架构共用 |
| Dockerfile 阶段 `runtime` | `node:24.22.1-alpine` + tini；无 `node_modules`；以 `node` 用户运行；`EXPOSE 3000 8443`；健康检查 `edgeweir-healthcheck` |

基础镜像按 tag 与多架构 index digest 固定。镜像版本号为 `<YYYYMMDD>-<commit>`（`scripts/image-version.sh`），写入 `EDGEWEIR_VERSION` 与镜像标签 `org.opencontainers.image.version`；完整提交 ID 写入 `org.opencontainers.image.revision`。开发命令与测试见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 可观测性

| 项 | 行为 |
| --- | --- |
| 日志 | 每个事件一行 JSON；`warn`、`error` 写 stderr，其余写 stdout；级别由 `LOG_LEVEL` 控制 |
| `/healthz` | 返回状态与版本号 |
| 容器健康检查 | `ROLE=worker` 只检查进程存活；其他角色请求 `http://127.0.0.1:${PORT}/healthz` |
| 节点状态 | 在线状态、已应用 revision、数据面健康、源站健康来自 `node_config_status` 与 `origin_health` |
