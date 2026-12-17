# 子铭 · 软件授权管理后台

面向 ISV 的通用软件授权管理 SaaS 的管理后台。核心业务：给软件产品定义功能与套餐、
给客户签发授权码、按设备绑定激活、按周期续费与暂停，并把每一次验证与每一次人工操作都留痕。

技术栈

```
Next.js 16.4.6（App Router + Cache Components）
React 19.3 · TypeScript 5
Tailwind CSS 4 · shadcn/ui（radix-nova）
Prisma 7.10.1 + PostgreSQL 16（驱动适配器 @prisma/adapter-pg）
Vitest 5（单元 + 集成）· Playwright 1.64（端到端）
```

---

## 1. 快速开始

### 1.1 起数据库

```bash
docker run -d --name licensing-pg \
  -e POSTGRES_PASSWORD=local_dev_placeholder_only \
  -e POSTGRES_USER=licensing \
  -e POSTGRES_DB=licensing \
  -p 127.0.0.1:55432:5432 postgres:16-alpine
```

### 1.2 安装依赖，初始化独立开发库

需要 Node.js 22+ 和 npm 10+。在 Bash 中执行以下示例。先确认上面的容器已启动、数据库能接受连接，且 `licensing` 是可清空的开发库。

> **`npm run db:seed` 会清空业务数据并重新生成演示密钥。** 迁移、种子脚本与应用都使用 `LICENSE_DB_URL`。把它设为本次专用数据库，并为该实例指定独立的签名和备份目录。种子脚本使用 `TRUNCATE ... RESTART IDENTITY CASCADE`，会影响同库的其他实例。[种子脚本](prisma/seed.ts)

```bash
export LICENSE_DB_URL="postgresql://licensing:local_dev_placeholder_only@127.0.0.1:55432/licensing?schema=public"
export SIGNING_KEY_DIR=.keys
export BACKUP_LOCAL_DIR=.backups
npm ci
npx prisma generate
npm run db:migrate
npm run db:seed
```

每次干净安装都需要执行 `npx prisma generate`，类型检查与部分单测依赖它生成的 `src/generated/prisma/`。构建时 Turbopack 将 `ssh2` 的可选原生模块 `cpu-features` 映射到 JS 替身，避免打包原生插件失败。[构建配置](next.config.ts) · [模块替身](src/lib/shims/cpu-features-noop.cjs)

### 1.3 起服务

```bash
npm run dev            # http://localhost:3000
```

### 1.4 登录

| 账号 | 角色 | 密码 | 能做什么 |
| --- | --- | --- | --- |
| `owner@example.invalid` | owner | `DEMO_ONLY_NotForProd_2026` | 全部权限 |
| `ops@xinglan.dev` | operator | `DEMO_ONLY_NotForProd_2026` | 签发/续费/暂停/解绑，不能改产品与组织 |
| `audit@xinglan.dev` | viewer | `DEMO_ONLY_NotForProd_2026` | 只读（用于验证权限门控） |

组织：星岚软件（时区 `Asia/Shanghai`）。

### 1.5 测试与隔离恢复演练

主应用和安装器分别运行单测，用例数及通过情况以各命令输出为准。

```bash
npm run typecheck
npm run test
npm run test:installer
npm run lint:openapi
npm run build
npx playwright test --list
```

集成和端到端用例都会写入数据。为每套测试准备可清空的数据库和独立目录，按第 1.2 节初始化，并让对应的服务进程使用同一组设置。下面的本地示例让两个测试套件分别使用 3000 和 3001 端口。

- 集成测试连接 3000 端口上已启动的测试实例。运行 `TEST_BASE_URL=http://127.0.0.1:3000 npx vitest run -c vitest.integration.config.mjs`。
- Playwright 首次使用前运行 `npx playwright install chromium`。本地可在 3001 启动专用开发实例，另开终端运行 `E2E_BASE_URL=http://127.0.0.1:3001 npm run e2e`。测试配置默认尝试复用 3001 端口的服务，端口空闲时启动 `next start -p 3001`，此时需先构建并配置独立沙箱环境。[Playwright 配置](playwright.config.ts)
- 备份用例会创建本次专用的本地存储目标和策略，结束后删除两项配置。恢复演练默认在 `BACKUP_PG_CONTAINER` 指定的 PostgreSQL 容器里执行，默认容器名为 `licensing-pg`。演练会新建临时库，实际恢复后核对表数、授权行数和关键列，最后清理临时库。[备份用例](tests/e2e/05-backups.spec.ts)

使用本机 PostgreSQL 时，将 `LICENSE_DB_URL` 指向专用回环库（`127.0.0.1`、`localhost` 或 `[::1]`）。本机演练仅适用于 `development` 或 `sandbox`。测试角色需要建库权限，服务进程的 `PATH` 中需要可用的 `pg_dump`、`createdb`、`pg_restore`、`psql` 和 `dropdb`。服务与 Playwright 进程均显式开启 `BACKUP_LOCAL_RESTORE=true`。

```bash
# 终端一，在已配置独立测试库的环境运行
BACKUP_LOCAL_RESTORE=true npm run dev -- -H 127.0.0.1 -p 3001

# 终端二，等待上面的服务就绪后运行
BACKUP_LOCAL_RESTORE=true E2E_BASE_URL=http://127.0.0.1:3001 npm run e2e
```

六语言 SDK 示例的构建和联调参数见 [SDK 示例说明](sdk-examples/README.md)。

---

## 2. 技术基线

授权生命周期与接口约定对应的实现位置如下。

| 规格 | 要求 | 落实位置 |
| --- | --- | --- |
| 0.1 | 一季度 = `month 3`、一年 = `month 12`（自然月，月末钳制），不是 90/365 天 | `src/lib/domain/period.ts` |
| 0.1 | 永久授权 `expires_at` 为 NULL | 同上，`addDuration` 返回 `null` |
| 0.2 | 起算方式 `on_first_activation` / `fixed_start` | 激活事务内写 `starts_at` |
| 3.2 | `effective_status` 九级优先级 | `src/lib/domain/effective-status.ts`；列表筛选在 SQL 里复刻同一套 CASE |
| 3.2 | 次数/设备上限**只影响新激活** | `computeEffectiveState` 的 `activationBlockReason` 分支 |
| 3.4 | 首激活 `SELECT ... FOR UPDATE` | `src/lib/services/activations.ts` |
| 3.5 | 未到期顺延、已过期从 `server_now` | `renewalStart` |
| 4.4 | 统一错误码表 | `src/lib/http/api.ts` |
| 4.7 | 激活需 `Idempotency-Key` | `src/lib/http/public-api.ts`（回放带 `x-idempotent-replay`） |
| 8 | 10 种 Webhook 事件 | `src/components/developer/webhook-dialogs.tsx`、投递队列 |
| 15 | 后台 UI/UX 规范 | [`docs/design-system.md`](docs/design-system.md) |

---

## 3. 页面地图

```
/                                    → 重定向到 /app/dashboard
/login · /forgot-password · /reset-password   认证（独立布局，无侧栏）

/app（后台布局：Sidebar + Topbar + 内容区 + 页脚）
├─ 工作台
│  └─ /app/dashboard                 数据总览
├─ 业务管理
│  ├─ /app/products                  软件产品列表
│  ├─ /app/products/[id]             产品详情（概览/功能/套餐/凭证）
│  ├─ /app/customers                 客户管理
│  ├─ /app/customers/[id]            客户档案（资料/授权/身份绑定）
│  ├─ /app/plans                     授权套餐
│  ├─ /app/features                  功能权限（跨产品）
│  ├─ /app/licenses                  授权管理
│  ├─ /app/licenses/[id]             授权详情（6 个 Tabs）
│  ├─ /app/devices                   激活设备
│  └─ /app/devices/[id]              设备详情（档案/绑定/事件）
├─ 开发者中心
│  ├─ /app/developer/api             API 接入（真实连通性自检）
│  ├─ /app/developer/credentials     API 凭证
│  ├─ /app/developer/usage           调用量、成功率、错误码分布
│  ├─ /app/developer/webhooks        Webhook 端点
│  └─ /app/developer/webhooks/[id]   投递记录、重投与测试投递
├─ 安全审计
│  ├─ /app/security/signing-keys     签名密钥
│  ├─ /app/security/verification-logs 验证日志
│  └─ /app/security/audit-logs       操作审计
└─ 系统管理
   ├─ /app/settings/members          管理员
   ├─ /app/settings/roles            角色与权限
   ├─ /app/settings/organization     组织设置（时区）
   ├─ /app/settings/system           系统设置
   ├─ /app/settings/backups          备份与灾备（目标/策略/作业/演练）
   └─ /app/settings/profile          个人设置（资料/改密/MFA）
```

`src/app` 下有 48 个 `page.tsx`，其中管理后台 26 页、公开开发者文档 17 页、认证 3 页，另有根入口和 `/openapi`。开发者文档入口为 `/developers`，在线契约浏览为 `/developers/openapi`。

按 `route.ts` 文件计数，主应用共 80 个路由处理文件。同一文件中的多个 HTTP 方法合计为一个路由。

| 范围 | 数量 | 内容 |
| --- | ---: | --- |
| `src/app/api/v1` | 71 | 管理 55 个（含备份与灾备 12 个）、认证 5 个、公开协议与状态 11 个 |
| `src/app/developers` | 6 | 5 个机器可读文档和 1 个页面浏览量上报接口 |
| `src/app/health`、`src/app/metrics` | 3 | 存活、就绪及 Prometheus 指标 |

可在项目根目录复核文件计数。独立安装器的页面和接口位于 `packages/universal-installer`，单独统计。

```bash
rg --files src/app -g 'page.tsx' | wc -l
rg --files src/app/api/v1 -g 'route.ts' | wc -l
rg --files src/app -g 'route.ts' | wc -l
```

### 3.1 部署形态

从 GitHub 在全新 Linux 服务器上部署并首次创建生产管理员，按[部署教程](docs/DEPLOYMENT-TUTORIAL.md)操作。教程覆盖全新 systemd 部署、管理员首次登录、验收与后续升级。上线已有数据的实例时先阅读[服务器恢复手册](docs/SERVER-RESTORE.md)与[部署参考手册](docs/DEPLOY-v15.md)，保留原环境文件、数据库和签名私钥。

根目录的 docker-compose.yml 提供独立 Compose 部署路线。初始管理员由一次性 core seed 创建，首次管理员邮箱和口令应通过命令行临时输入，不要放进仓库或环境文件。npm run db:seed 默认是**全量演示种子**，会清空业务表，不能用于生产已有数据库。

| 实例 | 监听 | `DEPLOYMENT_ENV` | 数据库 | 签名密钥 | 用途 |
| --- | --- | --- | --- | --- | --- |
| `licensing-saas` | `127.0.0.1:3100`（反代 `<你的域名>`） | `production` | `licensing` | `.keys-prod` | 真实客户 |
| `licensing-saas-sandbox` | `127.0.0.1:3101` | `sandbox` | `licensing_sandbox` | `.keys-sandbox` | 接入联调 |

生产环境变量在 `/etc/licensing-saas/production.env`（0600，systemd `EnvironmentFile` 注入，
优先于项目 `.env`）；模板见 [server.env.template](server.env.template)。两个实例共用同一份构建产物，
隔离靠数据库、密钥目录、限流前缀与凭证的 `environment` 字段，不靠部署到不同机器。

### 3.2 授权详情页的 6 个 Tab

概览（含有效状态推导、配额进度、时间线）· 激活设备（解绑/禁用）· 功能权限（合并套餐默认值
与授权快照）· 续费记录 · 验证日志 · 操作历史。

---

## 4. 业务闭环

### 4.1 人工侧（后台）

```
建产品 → 定义功能（code/类型/默认值）→ 建套餐（周期/设备数/功能覆盖）
→ 建客户 → 签发授权（选产品+套餐，生成兑换码）→ 客户激活 → 设备出现在「激活设备」
→ 需要时：续费（顺延）/ 暂停（停心跳）/ 解绑 / 撤销（终态）
```

### 4.2 客户端侧（公开 API）

```
POST /api/v1/activation-challenges   拿挑战（含 canonical_message）
→ 本地用 Ed25519 私钥签名
→ POST /api/v1/activations           带 x-client-id + Idempotency-Key
→ POST /api/v1/activations/heartbeat 定期心跳，保存新返回的 refresh_token
→ GET  /api/v1/activations/[id]/entitlements  读功能开关
→ POST /api/v1/activations/deactivate         带 Idempotency-Key 解绑
```

在后台 `/app/developer/api` 页可直接点「连通性自检」，用真实凭证发一次挑战请求并看到响应。

---

## 5. 目录结构

```
src/
├─ app/
│  ├─ (auth)/                 登录、忘记密码、重置密码
│  ├─ app/                    后台（layout 为 AppShell）
│  ├─ developers/             公开文档、机器可读契约与浏览量上报
│  └─ api/v1/                 71 个 API 路由
│     ├─ auth/                登录、登出、会话、找回/重置密码
│     ├─ admin/               管理接口（全部 withAdmin + RBAC）
│     └─ (根)                 公开客户端接口
├─ components/
│  ├─ app/                    通用组件（Shell/表格/筛选/反馈/徽章/图表…）
│  ├─ ui/                     shadcn/ui 基础控件
│  ├─ catalog/                产品、客户、套餐、功能的表单弹窗
│  ├─ developer/              凭证与 Webhook 弹窗
│  ├─ licensing/              签发抽屉、授权操作、功能覆盖编辑器、激活操作
│  ├─ security/               日志抽屉、签名密钥弹窗
│  └─ settings/               成员弹窗
├─ lib/
│  ├─ domain/                 周期、有效状态、授权码、权限、审计（纯函数）
│  ├─ auth/                   密码、TOTP、会话、CSRF、密钥封装
│  ├─ http/                   响应封装、错误码、限流、公共 API 中间件
│  ├─ services/               业务事务（签发、续费、激活…）
│  ├─ client/                 前端 fetch 封装、useResource、会话上下文
│  ├─ developers/             文档中心导航、llms.txt 生成器（由契约派生）
│  └─ config.ts               LICENSE_DB_URL / SESSION_SECRET / 签名密钥目录
├─ generated/prisma/          Prisma Client（生成物，勿手改）
prisma/
├─ migrations/                DDL 的唯一事实来源
├─ schema.prisma              由 db pull 自省生成
└─ seed.ts                    演示数据
packages/universal-installer/ 通用安装器（阶段 3 拆出：自带 README/package.json/tests，
                              不反向 import 授权系统业务模块，只经 host/ 四个耦合文件）
sdk-examples/                 六语言可运行示例 + verify.mjs（Preview，非已发布 SDK）
tests/
├─ unit/                      主应用单元与契约测试
├─ integration/               HTTP 和数据库集成测试
└─ e2e/                       Playwright 端到端用例与登录准备
docs/                         交付文档（见下）
```

---

## 6. 文档

### 6.1 开发与接口

| 文件 | 内容 |
| --- | --- |
| [`docs/api.md`](docs/api.md) | 统一响应与错误码、管理和公开接口、列表分页、页面与接口对应关系 |
| [`docs/design-system.md`](docs/design-system.md) | 设计 Token、组件规范、按钮七状态、响应式断点、禁用清单 |
| [`docs/ai-integration-prompt.md`](docs/ai-integration-prompt.md) | 给 AI 编程工具的接入提示词（禁止事项、值分级、自检清单） |
| [`sdk-examples/README.md`](sdk-examples/README.md) | 六语言示例、错误映射表、各平台踩坑（全部 Preview，非已发布 SDK） |
| [`public/openapi/openapi-v1.yaml`](public/openapi/openapi-v1.yaml) | OpenAPI 3.1 公开接口契约 |

### 6.2 运行与运维

| 文件 | 内容 |
| --- | --- |
| [服务器恢复手册](docs/SERVER-RESTORE.md) | 备份准备、数据库恢复、配置注入、核验与回滚 |
| [部署教程](docs/DEPLOYMENT-TUTORIAL.md) | GitHub 全新部署、管理员首启、运营验收与升级 |
| [`docs/operations.md`](docs/operations.md) | 发布管理、容量与成本、事件响应（含密钥泄漏处置与客户通告模板）、状态页、日常任务 |
| [`docs/observability.md`](docs/observability.md) | `/health/live`·`/health/ready`·`/metrics`、指标清单、日志前缀、告警分级、排障路径 |
| [`SECURITY.md`](SECURITY.md) | 漏洞报告流程、支持范围、设计上的安全边界、部署侧必做项 |
| [`docs/privacy.md`](docs/privacy.md) | 采集范围、保留期限、脱敏、导出、删除与匿名化、跨境 |

### 6.3 过程记录

| 文件 | 内容 |
| --- | --- |
| [`CHANGELOG.md`](CHANGELOG.md) | v1.5.0 的完整变更记录与已知限制 |
| [`docs/v15-audit.md`](docs/v15-audit.md) | v1.5 规格包逐条审计与 P0/P1/P2 落地状态（审计阶段快照） |
| [`docs/HANDOFF.md`](docs/HANDOFF.md) | 已完成/待办、快速恢复、踩坑清单 |
| [`docs/vibehub-terminology.md`](docs/vibehub-terminology.md) | VibeHub 安装记录、20+ 术语对照（带真实内链）、术语如何改变实现 |

---

## 7. 安全约定

- 授权码只存 HMAC-SHA256 摘要，列表展示打码为 `••••-••••-••••-3456`，明文只在签发时出现一次；
  换 pepper 走版本环（新值签发、旧值只读校验并就地重哈希），不会让存量授权码失效；
- 凭证 secret 只存 SHA-256，公开客户端不签发 secret；
- MFA 密钥、Webhook 签名密钥、备份存储凭证用 `SECRETBOX_KEY` 做 AES-256-GCM 信封加密，
  与 `SESSION_SECRET` 分离，支持密钥环轮换（`scripts/rotate-secrets.mts`）；
- 签名私钥落盘 `.keys-prod/<kid>.pem`（生产）/ `.keys-sandbox/`（沙箱），权限 `0600`，不进 Git，
  接口只暴露公钥指纹，私钥无下载路径；
- 会话 Cookie `HttpOnly` + `SameSite=Lax`，`Secure` 按 `APP_BASE_URL` 的协议自动开启；
- 管理端会话写操作要求 CSRF 双提交令牌；
- 每个管理写操作都写 `audit_logs`（含前后值 diff，敏感字段脱敏）；
- Webhook 出站强制 SSRF 校验（私网/链路本地/云元数据/CGNAT/IPv6 ULA 全拒，DNS 解析后逐 IP 复核）；
- **生产启动闸门（阶段 1 收紧）**：判定只看 `NODE_ENV`——生产构建只要 `bootSafetyIssues()` 非空就
  `process.exit(1)`，与 `DEPLOYMENT_ENV` 写什么都无关。拦的是：`SESSION_SECRET` / `LICENSE_HMAC_PEPPER` /
  `BACKUP_ENCRYPTION_KEY` 仍是开发默认值、`DEV_MAIL_SINK≠false`、生产共用开发签名目录、
  以及「`NODE_ENV=production` 但 `DEPLOYMENT_ENV` 是 development」这种把生产构建当开发跑的错配
  （sandbox 例外：它是显式隔离部署，另有 `.keys` / `.backups` 不得与生产共用的独立规则）。
  只 `throw` 不够——Next 16 会吞掉 instrumentation 异常并继续监听端口、所有请求回 500，
  systemd 仍显示 `active`，所以这里显式退出；单测在 `tests/unit/boot-gate.test.ts`；
- **全站安全响应头（阶段 1）**：`next.config.ts` 关掉 `X-Powered-By`，并对 `/:path*` 统一下发
  `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、
  `Referrer-Policy: strict-origin-when-cross-origin`、`Permissions-Policy`（关 camera/microphone/geolocation）
  与 `Content-Security-Policy-Report-Only`（先只报告不拦截，避免 Next 内联脚本被打挂；
  转正式头的步骤写在 `next.config.ts` 的注释里）。
  反向代理应避免重复设置 `X-Frame-Options`。
- **生产防呆护栏（阶段 2）**：`prisma/seed.ts` 在**连库之前**判断身份——`NODE_ENV=production` 或
  `DEPLOYMENT_ENV=production` 时默认拒绝执行（退出码 1），只有显式 `ALLOW_DEMO_SEED=true` 才放行，
  且放行前打 ⚠️ 横幅（脚本会清空业务数据）。`DEPLOYMENT_ENV=production` 启动时还会查 `users` 表，
  发现 `*@xinglan.dev` 或种子 displayName 的账号就并入启动闸门拦下（阶段 1 规则 → 退出码 1）；
  查库失败（全新实例还没建表）只降级为警告，不拦启动。单测在 `tests/unit/seed-guard.test.ts`、
  `tests/unit/demo-accounts.test.ts`。
- **上线前自检（阶段 2）**：`npm run check:prod-env -- --env-file /etc/licensing-saas/production.env`
  （不传 `--env-file` 则读当前目录 `.env`）。逐项输出 PASS/FAIL，任一 FAIL 退出码 1，
  可直接串进发布脚本。九项：四把密钥（`SESSION_SECRET` / `LICENSE_HMAC_PEPPER` / `BACKUP_ENCRYPTION_KEY` /
  `SECRETBOX_KEY`）是否仍是开发默认值、`DEPLOYMENT_ENV` 是否 production、`DEV_MAIL_SINK` 是否 false、
  `SIGNING_KEY_DIR` 是否还是 `.keys`、`APP_BASE_URL` 是否 https、`LICENSE_DB_URL` 是否仍在用开发口令。
  **只输出结论**：不打印密钥值、长度、片段，连接串只报 host 与口令性质。
- **安装器已与授权系统解耦（阶段 3）**：后台任务（webhook dispatcher、backup scheduler）的启动条件
  只看数据库是否就绪（`webhook_deliveries`、`backup_policies` 两张表存在），**不再读安装器锁文件**；
  `/` 恒重定向到 `/app/dashboard`，不再按安装状态分流。安装器的页面、API 与 lib 已整体移到
  `packages/universal-installer/`（自带 README 与测试，耦合点只有 `host/` 下四个文件），
  授权系统的构建产物里没有 `/install` 与 `/api/install/*`。
  `installer_records` 表从 `schema.prisma` 移除，但**表和数据继续留在库里**——
  迁移 `20261113000000_installer_records_handoff` 是空迁移（纯注释、零 SQL），不产生任何 DROP。
- **备份明文通道要双重确认（阶段 4）**：生产环境下 `http://` 且**非回环**的备份目标，除了目标上显式
  `tls_verify=false`，还必须设 `ALLOW_INSECURE_BACKUP_HTTP=true` 才能保存与执行；缺任一项，保存返回
  400 `INSECURE_HTTP_NOT_CONFIRMED`，执行期直接跳过该目标并把作业降级为 `degraded`（不会静默明文发送）。
  回环（`localhost` / `127.0.0.0/8` / `::1`）与 `https` / `sftp` / `local` 不受影响，非生产环境行为不变。
  放行过的目标写 `audit_logs.action = backup.target_insecure_accepted`，备份设置页显示红色「明文传输」徽章。
  上线前核对备份设置页的目标协议和最近一次实际投递状态。
