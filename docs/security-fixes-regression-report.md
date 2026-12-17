# 安全审查五项修复与回归报告

报告日期：2026-11-15（Asia/Shanghai）。原始 Vitest 控制台时间保留执行环境输出，见证据文件。

本轮承接已授权的五项修复与推送任务。基线提交为 `2a8ad14da63f4ad61e1ecab55be8ea1435833c99`。没有开展新阶段，也没有部署生产；最终提交哈希、远端对齐和提交后健康检查由交付消息提供。

## 1. 执行边界与总结果

- 主工作区：`/root/授权saas`；测试、构建均在独立副本 `/tmp/stage5-iso` 执行，使用副本自己的 `node_modules`。没有在主工作区执行 `npm ci/install`。
- PostgreSQL：专用容器 `stage5-validation-pg`，仅映射 `127.0.0.1:5545`；临时库 `licensing_stage5_validation` 与 `licensing_stage5_policy`。迁移、种子、第二组织及测试写入均限于这两个临时库，显式设置 `LICENSE_DB_URL` 与 `BACKUP_PG_CONTAINER`。
- 应用：sandbox 实例 `127.0.0.1:3015`；production 策略验证实例 `127.0.0.1:3016`。后者仍使用专用临时库、临时密钥和独立测试账号，不是生产实例。
- 没有写生产 `licensing` 库，没有重启 `licensing-saas.service`。3100 仅执行只读健康请求。
- 全部集成用例使用真实 HTTP、真实 PostgreSQL，并复用现有登录/CSRF 工具。DNS 负例使用真实解析；HTTP 协议夹具监听本机专用随机端口，不替换权限、数据库或业务层。
- 新增单元测试明确使用 `node:dns`、`node:http(s)`、`ssh2` 的底层替身，验证连接参数和 DNS 绑定。它们与真实集成结果分开统计，不作为真实网络取证。

| 检查 | 真实结果 | 增减构成 |
| --- | --- | --- |
| `npx vitest run -c vitest.integration.config.mjs` | 4 文件，35/35 passed，exit 0 | 原 24 + 新增 11；无删除、无 skip |
| production 未开启环境确认：联合策略文件 | 1 文件，2/2 passed，exit 0 | 同一新增参数化测试的另一环境执行，不重复计为新测试 |
| production 开启双确认：联合策略文件 | 1 文件，2/2 passed，exit 0 | 同上 |
| `npm run test` | 26 文件，354/354 passed，exit 0 | 原 269 + 新增 85；无删除、无 skip |
| `npm run typecheck` | exit 0，无类型错误 | 最终测试夹具调整后再次通过 |
| `npm run lint` | exit 0，0 errors / 50 warnings | 既有警告；新增/最终调整文件另做 ESLint，exit 0 |
| `npm run build` | exit 0，静态页面 102/102 | 隔离副本，sandbox 配置 |

原始输出摘要：

```text
Test Files  26 passed (26)
     Tests  354 passed (354)
[validation-exit: 0]

Test Files  4 passed (4)
     Tests  35 passed (35)
  Start at  19:06:40
  Duration  7.35s
[validation-exit: 0]

production 未确认：Tests 2 passed (2)，Duration 1.20s，exit 0
production 双确认：Tests 2 passed (2)，Duration 1.35s，exit 0
```

完整选定命令输出与逐个负向请求状态码见同目录 `security-fixes-regression-evidence.txt`。没有把一次测试中的请求数量冒充 Vitest 测试条数。

## 2. 本轮发现的真实问题

以下五项为本轮审查确认并修复的问题；其中前两项属于备份出站安全缺口，后三项属于 CI/既定配置语义的执行阻断。没有把代码可达性推断说成已成功读取云元数据，也没有声称发生过生产泄露。

### 2.1 备份连接缺少 DNS 校验与受检地址绑定

**问题与根因：** 创建/更新时仅做 URL/字面地址检查；S3、WebDAV 原来交给 `fetch` 建连，SFTP 直接把域名传给 `ssh2`。公网形式域名解析到私网时，连接层没有保证校验所有解析结果，并使用同一次受检 IP 建连；先检查后再次默认解析也可能形成 DNS rebinding 窗口。

**修改文件：**

- `src/lib/domain/outbound-url.ts`
- `src/lib/services/backup/http.ts`（新增）
- `src/lib/services/backup/adapters/s3.ts`
- `src/lib/services/backup/adapters/webdav.ts`
- `src/lib/services/backup/adapters/sftp.ts`

**修复：** HTTP(S) 先检查字面 IP，再把 `safeLookup` 直接交给 socket；全地址族查询、逐项检查全部答案，再按 socket 的 family 要求返回同次受检地址，`agent:false` 避免复用连接绕过本次检查。HTTPS 保留原 hostname、SNI 和证书验证。SFTP 先取得受检 IP 再交给 `ssh2`，保留固定 host key 校验和 15 秒 SSH ready timeout；SFTP 不设置回环豁免。开发回环例外也要求解析结果本身确为回环地址。

**复验：** 真实 DNS `localtest.me -> 127.0.0.1,::1`；三个协议的真实管理连接测试均为 HTTP 200、`passed=false`，错误含 SSRF/非公网地址，数据库记录 failed，夹具收到零请求。单元另验证混合公网/私网、IPv4/IPv6、mapped/NAT64、family 筛选前全验、单次 DNS、TLS 原域名和 SFTP hostVerifier。

### 2.2 S3 自动跟随重定向；WebDAV 需锁住下载/删除的 3xx 失败语义

**问题与根因：** S3 使用默认 `fetch`，默认会跟随重定向，跳转后的地址不受原 URL 静态检查约束。WebDAV 已有手动重定向，但需要明确拒绝 GET/DELETE 的 3xx，防止把跳转响应当作成功下载/删除。

**修改文件：** `src/lib/services/backup/http.ts`、`src/lib/services/backup/adapters/s3.ts`、`src/lib/services/backup/adapters/webdav.ts`。

**修复：** 备份传输改用不自动跳转的 HTTP(S) 请求；S3/WebDAV GET、DELETE 对 3xx 明确报错。WebDAV 仅保留 MKCOL 的同源、同路径、精确增加一个尾斜杠的 301/308 兼容判断，仍不实际 follow；跨源、换路径、改变查询或带 fragment 的 Location 均不享受该例外。连接测试下载后还要求成功状态及完整字节相等。

**复验：** 两协议真实 302 夹具均 `redirectHits=1, internalHits=0, passed=false`；两个正常端点均 `passed=true`，完成 4096 字节二进制 put/get/remove。单元逐个覆盖 GET/DELETE × 301/302/303/307/308，及 MKCOL 精确例外。

### 2.3 CI 用 development 身份启动生产构建，触发启动守卫

**问题与根因：** CI `next start` 运行的是生产构建，却使用 development 部署身份；既有启动守卫要求 production 或 sandbox，导致集成实例无法按预期启动。

**修改文件：** `.github/workflows/ci.yml`、`docs/operations.md`。

**修复：** CI 使用 sandbox 部署身份、`licensing_stage5_ci` 专用库、runner 临时密钥/备份目录和 sandbox 凭证；仅 seed 步骤设置 `NODE_ENV=test`，应用仍以生产构建启动。不关闭生产启动守卫。

**复验：** 本机以相同身份组合 build + next start 成功，并通过 35 条真实集成；CI YAML 静态核验确认专用库、临时目录、seed 范围及原门禁保留。GitHub Actions 云端没有在本轮本机验证期间执行，不宣称云端 CI 已绿。

### 2.4 CI 未指定集成配置，默认 unit include 无法选中 integration

**问题与根因：** 默认 Vitest 配置只收集 unit，CLI 文件过滤不会覆盖配置的 include。只传 integration 路径会无文件或漏跑。

**修改文件：** `.github/workflows/ci.yml`、`docs/operations.md`。

**修复：** 显式执行 `npx vitest run -c vitest.integration.config.mjs`，保留集成串行文件执行约定，避免共用临时库相互干扰。

**复验：** 实际收集 4 文件 35 测试，全部通过，exit 0；不是以 unit 结果代替 integration。

### 2.5 静态 HTTPS 限制提前挡住既定 HTTP 双确认

**问题与根因：** API/factory 先执行仅准 HTTPS 的出站检查，尚未到达生产 HTTP 双确认判断就被拒绝，导致阶段 4 的显式确认无法贯通。

**修改文件：**

- `src/lib/domain/outbound-url.ts`
- `src/lib/services/backup/target-guard.ts`
- `src/lib/services/backup/factory.ts`
- `src/lib/services/backup/adapters/s3.ts`
- `src/lib/services/backup/adapters/webdav.ts`
- `src/app/api/v1/admin/backups/destinations/route.ts`
- `src/app/api/v1/admin/backups/destinations/[id]/route.ts`

**修复：** 将备份的协议许可与地址许可拆开；新增显式 `allowHttp`，不豁免私网。API/factory 必须继续通过现有双确认判断后才落库/构造适配器：生产公网 HTTP 需要 `tlsVerify=false` 且 `ALLOW_INSECURE_BACKUP_HTTP` 严格为 `true`。组织内凭证筛选、权限中间件、404/403 语义保留。Webhook 不传该放行参数，默认公网 HTTP 仍拒绝。

**复验：** 两协议在 production 无环境确认时，`tlsVerify=true/false` 均 400 `INSECURE_HTTP_NOT_CONFIRMED`；环境确认开启后 true 仍 400、false 为 201。已确认目标执行连接测试进入 DNS SSRF 拒绝，证明 factory 也贯通协议许可；再 PATCH 回 `tlsVerify=true` 得 400 且 `updated_at` 不变。云元数据端点始终 400 `INVALID_REQUEST`。

## 3. 新增用例逐项清单

### 3.1 本轮新增集成：11 条

新增 `tests/integration/backup-transport.test.ts`，9 条：

1. WebDAV 域名解析到回环：连接失败、库记录 failed、夹具零请求。
2. S3 域名解析到回环：同上。
3. SFTP 域名解析到回环：同上。
4. WebDAV 302 指向内网：不跟随、不误报 passed。
5. S3 302 指向内网：同上。
6. WebDAV 正常端点：连接成功，4096 字节往返并删除。
7. S3 正常端点：同上。
8. WebDAV sandbox 公网形式 HTTP 创建/更新通过，metadata PATCH 拒绝且库不变。
9. S3 sandbox 公网形式 HTTP：同上。

新增 `tests/integration/backup-http-policy.test.ts`，2 条：

10. WebDAV 当前环境的 HTTP 双确认、factory 贯通、DNS SSRF、metadata 拒绝、拒绝更新后库不变。
11. S3 同上。

本轮按测试条目主目标分组：DNS SSRF 3 条、重定向 2 条、正常二进制传输 2 条、HTTP/SSRF 联合策略 4 条；跨租户新增 0、角色新增 0、路径穿越新增 0，沿用并完整复跑已有矩阵，不为增加数字复制测试。

### 3.2 既有阶段 5 矩阵：12 条，本轮全部复跑

- 跨租户：读 1、写 1、B 自有访问正例 1，加组织夹具自检 1，共 4 条。读用例内有 7 个资源请求（含备份目标/作业），写用例内有 9 个请求，均逐项 404；写后重新查询 B 侧快照完全相同。
- 角色：2 条。viewer 内含 13 项管理写请求全部 403，写后 A 快照不变；operator 产品/组织写 403，真实签发成功，暂停 200，撤销 403。
- SSRF：创建 Webhook 1、创建/更新备份目标 1、Webhook 重定向 1，共 3 条。Webhook 12 个 URL 逐项 400；备份 8 个创建 URL 及 1 个 PATCH 逐项 400；Webhook 302 仅记录跳转响应、不访问 Location。
- 路径：3 条。`root_path`/`remote_prefix` 的 `..`、`../../etc`、编码穿越共 6 个负向请求全部 400；绝对路径规范化正例和探针根目录边界正例通过。

逐个请求真实响应码保留在证据文件。测试条数为 `4 + 2 + 3 + 3 = 12`，请求数另列，二者不混算。

### 3.3 新增单元：85 条

| 文件 | 数量 | 覆盖 |
| --- | --- | --- |
| `tests/unit/backup-transport-policy.test.ts` | 39 | 默认 Webhook 策略、备份显式 HTTP 许可、双确认不豁免地址、全部 DNS 答案及地址族处理 |
| `tests/unit/backup-transport.test.ts` | 40 | 两适配器 DNS/socket/TLS/授权头、HTTP 许可、GET/DELETE 五种 3xx、WebDAV MKCOL 精确例外 |
| `tests/unit/backup-sftp-transport.test.ts` | 6 | 受检 IP 直连、混合 DNS 拒绝、字面私网拒绝、固定 host key 保留 |

原有测试文件 diff 为空；没有 `test.skip`、放宽旧断言或改权限模型来让测试通过。

## 4. 真实 HTTP 日志节选

```text
[backup-transport] DNS localtest.me -> 127.0.0.1,::1
[backup-transport] webdav DNS 私网 -> HTTP 200, passed=false, 连接失败: 拒绝连接到非公网地址 127.0.0.1（SSRF 防护）
[backup-transport] s3 DNS 私网 -> HTTP 200, passed=false, 连接失败: 拒绝连接到非公网地址 127.0.0.1（SSRF 防护）
[backup-transport] sftp DNS 私网 -> HTTP 200, passed=false, 连接失败: 拒绝连接到非公网地址 127.0.0.1（SSRF 防护）
[backup-transport] webdav redirect -> HTTP 200, passed=false, upstream=302, redirectHits=1, internalHits=0
[backup-transport] s3 redirect -> HTTP 200, passed=false, upstream=302, redirectHits=1, internalHits=0
[backup-transport] webdav positive -> HTTP 200, passed=true, binary=4096, deleted=true
[backup-transport] s3 positive -> HTTP 200, passed=true, binary=4096, deleted=true
[backup-transport] webdav sandbox HTTP POST=201 PATCH=200; metadata PATCH=400 INVALID_REQUEST
[backup-transport] s3 sandbox HTTP POST=201 PATCH=200; metadata PATCH=400 INVALID_REQUEST
[backup-http-policy] webdav env=production envConfirmed=false: tlsVerify=true POST=400; tlsVerify=false POST=400; metadata POST=400 INVALID_REQUEST
[backup-http-policy] s3 env=production envConfirmed=false: tlsVerify=true POST=400; tlsVerify=false POST=400; metadata POST=400 INVALID_REQUEST
[backup-http-policy] webdav env=production envConfirmed=true: tlsVerify=true POST=400; tlsVerify=false POST=201; metadata POST=400 INVALID_REQUEST
[backup-http-policy] s3 env=production envConfirmed=true: tlsVerify=true POST=400; tlsVerify=false POST=201; metadata POST=400 INVALID_REQUEST
```

连接测试接口本身以 HTTP 200 返回诊断结果，必须进一步检查 `data.passed`；上述负例还断言错误、失败落库和目标命中计数，不能将 HTTP 200 视为出站访问成功。production PATCH 和 factory DNS 断言在测试源代码中，控制台汇总行未逐个打印这些中间请求，报告不伪造额外 stdout。

## 5. 匿名 GET /app/dashboard=200 的核查

真实请求：

```text
anonymous GET /app/dashboard=200; html_bytes=12329; sensitive_payload_markers=0
anonymous GET /api/v1/admin/dashboard=401 CLIENT_AUTH_FAILED
anonymous GET /api/v1/auth/session=401 CLIENT_AUTH_FAILED
```

结论：本轮核查的匿名响应是页面空壳，没有发现向匿名请求下发工作台业务数据。不是仅凭 6 个标记未命中得出结论，还检查了数据路径：

- `src/app/app/dashboard/page.tsx` 是客户端组件；仅当 `hasPermission("dashboard:read")` 为真才向 `/api/v1/admin/dashboard` 取数。
- `src/lib/client/session-context.tsx` 初始 session 为 null，客户端请求 `/api/v1/auth/session`，权限判断依赖该 session。
- `src/app/app/layout.tsx` 仅传部署环境，不查询或注入数据库业务数据。
- `src/app/api/v1/admin/dashboard/route.ts` 在 `withAdmin(..., "dashboard:read", ...)` 内才执行数据库查询，并使用 session 组织 ID。

因此没有为页面状态码 200 修改权限模型。此结论针对已核查页面/接口，不泛化成所有页面均无任何风险。

## 6. 执行中失败及处理记录

1. 首次完整集成 27 passed / 8 failed。失败均发生在新增夹具创建目标时，返回 409；数据库原始错误为 `Unique constraint failed on the constraint: backup_storage_destinations_organization_id_name_key`。根因是新增参数化夹具复用组织内目标名称，未进入业务传输断言。给两个新增集成文件的目标名称增加递增序号后，最终 35/35。未修改业务唯一约束、旧测试或安全断言。
2. 首次旧单元基线注入了 sandbox 应用环境，原有环境测试报 `expected 'sandbox' to be 'development'`。单元运行独立设置 `DEPLOYMENT_ENV=development` 后原 269/269；最终 354/354。应用保持 sandbox/production 策略验证身份。
3. 一次从主目录误启动验证包装器，被 `Validation only in isolated copy` 护栏在 spawn 前拒绝；未在主目录执行测试。切到隔离副本后执行。
4. 构建有 5 条既有 Turbopack warning；全量 ESLint 有 50 条既有 warning；Vitest 有未来 Vite 配置加载方式提示。未将 warning 写成零警告，也未通过关闭门禁掩盖失败。

## 7. 交付与结束边界

- 修复、5 个新增测试文件和本报告一起提交；推送使用已授权的 origin，不将认证信息写入代码、remote、日志或报告。
- 3015 sandbox、3016 production 策略验证实例均已停止并核实端口释放；临时数据库和非密钥测试证据保留供复核，不删除用户原有环境。
- 停止隔离实例后只剩 3100 生产应用监听；只读健康响应如下，提交后还会复核：

```text
{"status":"ready","env":"production","checks":{"database":null,"signing_keys":null}}
HTTP 200
```

- 不部署本轮代码、不重启生产、不继续其他阶段。GitHub Actions 运行结果不在本机验证结论内。
