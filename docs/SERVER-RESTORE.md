# 新服务器恢复手册

> 这是操作方案，不是已完成的迁移。源码包不含任何生产业务数据或密钥。旧机先做离机备份并成功演练；没有可用备份不要重装。

## 一、环境和依赖

1. 准备 Linux、systemd、Docker、OpenSSL、CA 证书、解压工具、Node/npm。优先与旧机验证基线对齐（Node 26.13.0/npm 11.20.0），项目声明 Node ≥22/npm ≥10，数据库是 PostgreSQL 16。检查依赖制品源、端口、防火墙和时区。使用非 root 应用账号及其可读写目录；映射 PostgreSQL 至回环或内网，不暴露数据库。
2. 在交付目录用 `sha256sum -c licensing-saas-source-c66ba8e.zip.sha256` 验证校验文件，`unzip -t licensing-saas-source-c66ba8e.zip` 检查归档，再解到空目录。进入 `licensing-saas/`，在未配置真实数据库的工作副本运行：

```bash
npm ci
npx prisma generate --config prisma7.config.ts
NEXT_TELEMETRY_DISABLED=1 npm run verify
npm run test:installer
```

`npm run build` 从依赖复制 Scalar 静态 bundle；不要从旧机搬依赖、生成的 Prisma Client 或 `.next`。构建兼容性检查与运行期初始化分开，别在构建时传真实密钥。

## 二、填配置并恢复数据

1. 从根 `server.env.template` 另建受控生产/沙箱配置，各用独立库、应用端口、签名目录和会话设置。systemd 示例路径 `/etc/licensing-saas/production.env`、`/etc/licensing-saas/sandbox.env`，管理员可读，权限 0600，不进 Git。恢复旧库时必须保留其 HMAC 当期/历史版本和 pepper、SecretBox 当期/历史密钥、签名私钥，以及要复原的加密备份对应的备份密钥。不要只用新随机值替换旧材料。
2. 恢复生产和沙箱各自的快照、数据库角色及必要权限。恢复前核对 SHA-256、数据库版本和快照时点；目标必须是经确认的全新空库。下例用 PostgreSQL 容器，变量必须替换，容器身份由操作者妥善授权：

```bash
docker exec -i "${PG_CONTAINER:?}" pg_restore --list < "${DUMP_PATH:?}"
docker exec -i "${PG_CONTAINER:?}" pg_restore --exit-on-error --no-owner \
  -U "${DB_USER:?}" -d "${NEW_DB_NAME:?}" < "${DUMP_PATH:?}"
```

对比快照时点关键表行数、抽样主键及序列；例如 `organizations`、`customers`、`products`、`license_keys`、`activations`、`audit_logs`、`api_request_logs`。确认目标库连接后，安全注入本次目标 `LICENSE_DB_URL`，再运行 `npx prisma migrate status --config prisma7.config.ts`、`npx prisma migrate deploy --config prisma7.config.ts`，复查迁移状态和权限。旧 SQL 文本格式用 `psql -v ON_ERROR_STOP=1` 而不是 `pg_restore`。恢复既有环境时不跑 seed、`db:reset` 或 `pg_restore --clean`，也不直接运行旧 bootstrap。
3. 以服务同样的配置和运行用户确认目录读写和 PG 工具权限。对生产运行 `npm run check:prod-env -- --env-file /etc/licensing-saas/production.env`，按结果处理，不跳过启动闸门。备份 worker 若使用容器内 `pg_dump`，配置 `BACKUP_PG_CONTAINER` 并核实受控访问；不要为了方便给应用 `docker` 组权限，可按代码选用同主版本客户端。沙箱独立核验，不把生产检查脚本的环境要求套用到沙箱。

## 三、启动、验收和切换

1. 恢复旧机记录的 systemd unit、retention timer，并将路径、用户与端口改为新机值。应用 unit 核心：`WorkingDirectory=/opt/licensing-saas`、`Environment=NODE_ENV=production`、`EnvironmentFile=/etc/licensing-saas/production.env`、`ExecStart=/usr/bin/npm run start -- -p 3100 -H 127.0.0.1`、`Restart=on-failure`；确认 npm 绝对路径、非 root 用户和目录权限。沙箱用其环境文件和 3101。部署目录下配置好单元后再 `systemctl daemon-reload`、按实际 unit 名 `systemctl enable --now`，核对回环监听及 PG 连接。容器备选见根 `Dockerfile` 和 `docker-compose.yml`；不能和宿主实例复用端口，且必须验证容器备份/卷权限。
2. `/` 预期 307；`/login`、`/health/live`、`/health/ready`、`/api/v1/status` 预期 200。通过正确 HTTPS Origin 走 `/api/v1/auth/login`，验证 `lic_session` 和 `lic_csrf`，再测一条已授权只读管理接口；写请求需要 Origin 与对应 CSRF，仅在隔离环境测。查看近期应用 journal，确认没有启动闸门/数据库/备份错误。
3. 恢复 OpenResty/1Panel 站点，校验证书与私钥公钥指纹、证书链、续期和 reload；保护 `/metrics`。从已有环境安全核对 DNS、代理头和 HTTPS 跳转。连接测试和独立远端恢复通过后再启用计划任务与切 DNS。切换窗口冻结旧机写入、做最后快照及对账；不能让同一数据库同时受多个调度器影响。回滚保留旧机与快照，明确新旧数据写入归属。

## 四、ZIP 外必须另备

| 优先级 | 另备什么 | 必须核验 |
| --- | --- | --- |
| P0 | 生产与沙箱 PostgreSQL dump、全局角色/权限、快照时间、关键表行数、序列或卷一致性快照 | 旧机卷为 `licensing-pgdata`；备份到独立主机，证明两库均能恢复。角色导出可能含密码哈希，加密保管。 |
| P0 | 两套实际 env、生产和沙箱签名目录及现存旧路径、HMAC 历史 pepper、SecretBox 历史密钥、备份加密密钥 | 保留权限与对应版本，分别保管。核实生产 `LICENSE_DB_URL` 有效来源；已有生产 env 名单未出现该变量。 |
| P0 | 现有本地/同机容器备份卷和真正异地对象、远端账号/令牌/SSH 凭据、目标清单 | 同机 S3/SFTP/WebDAV 不算异机。校验独立远端下载、解密、空库恢复和计数；避免旧明文通道。 |
| P0 | OpenResty/1Panel 站点与挂载、TLS fullchain/私钥和 ACME 账号/续期脚本；DNS、系统防火墙、systemd 单元与清理 timer | 记录路径/端口/服务用户、权限和 reload 方式；证书可重签则先验证能签。 |
| P1 | 业务上传目录/对象存储、外部挂载与自定义文件、私有 registry 配置、部署在同机的其他服务与数据 | 本轮未确认全部上传落点，不把 `public/` 当用户上传备份。检查自定义文件存储和同机挂载。 |
| P2 | 私有 Git 历史（可选）、被排除的旧文档或截图（必要时加密留档） | ZIP 不含 `.git`；历史可能含凭据，禁止公开分发。 |

以上是清单，不代表已备份。**独立备份和源码 ZIP 都要移出即将重装的服务器；未完成异机恢复验收，不要重装。**
