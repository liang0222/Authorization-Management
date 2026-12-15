# 通用经验与替换项

| 步骤 | 可直接复用 | 每次替换/复核 |
| --- | --- | --- |
| 源码盘点 | `git status --short --branch`、`git ls-tree -r --name-only HEAD`、`git archive` | 项目名、提交 SHA、必要未跟踪资源、脱敏例外 |
| 运行盘点 | `systemctl show` 限查 WorkingDirectory/FragmentPath/EnvironmentFiles，`ss -ltnp` | 服务名、用户、监听 IP/端口、路径；不要输出 Environment |
| 依赖重建 | `npm ci`、`npx prisma generate --config prisma7.config.ts`、`npm run verify` | Node/npm、锁文件、ORM 配置、测试矩阵 |
| 数据恢复 | 备份清单→空库 restore→逐表/序列对账→迁移 | 主机/IP、容器、端口、库/角色、dump 路径、快照行数 |
| 部署切流 | systemd 回环绑定、OpenResty HTTPS、健康/登录/业务/日志验证 | 项目目录、UID/GID、公网域名/IP、证书、端口、Cron/timer |
| 加密与异地 | 密钥版本与备份分存，远端独立下载后灌库 | 签名私钥、当前/历史 HMAC、SecretBox、备份加密密钥、远端凭据和目标路径 |

```bash
# BASE_URL 替换成隔离实例或已授权入口。
for route in / /login /health/live /health/ready /api/v1/status; do
  curl -sS --max-time 5 -o /dev/null -w "$route %{http_code}\n" "${BASE_URL:?set BASE_URL}$route"
done

# 检查证书与私钥是否配对；只输出公钥摘要。
openssl x509 -in "${FULLCHAIN:?}" -noout -pubkey | openssl dgst -sha256
openssl pkey -in "${TLS_KEY:?}" -pubout | openssl dgst -sha256
```

`LICENSE_DB_URL`、URL 安全编码密码、应用账号和真实密钥仅由授权人员从可信来源写入私密配置。不要把示例账号、真实地址或任何秘密复制到文档或命令历史。
