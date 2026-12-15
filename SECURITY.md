# 安全策略

## 报告漏洞

发现安全问题请**不要**公开开 Issue。发邮件到 `security@xinglan.dev`，内容包含：

- 影响的版本（例如 `v1.5.0`）与部署形态（生产 / 沙箱）；
- 复现步骤与最小复现请求（curl 即可）；
- 实际影响与你判断的严重级别；
- 是否已在别处披露。

我们会在 3 个工作日内确认收到，30 天内给出修复计划或缓解说明。修复发布后，
经你同意会在 `CHANGELOG.md` 致谢。

## 支持范围

| 版本 | 安全更新 |
| --- | --- |
| 1.5.x | 支持 |
| ≤ 1.4 | 不支持，请升级 |

## 设计上的安全边界

这些不是漏洞，是明确的取舍，报告前请先确认：

- **授权码明文不落库**。数据库只存 HMAC-SHA256 摘要与前后 8 / 4 位提示；明文只在签发或重发瞬间返回一次。
  因此“从数据库读出授权码”在设计上不可能，也不提供任何找回接口。
- **签名私钥不出后端**。`GET /admin/signing-keys` 只返回公钥指纹与私钥文件的相对引用，
  没有任何接口能下载私钥内容。
- **`X-Client-ID` 是公开标识，不是密码**。公开客户端不上线 secret；安全性来自设备私钥签名，
  不是来自这个 ID 的保密性。
- **公开文档站免登录**。文档、OpenAPI、llms.txt 都允许匿名读取；调用业务接口仍然需要凭证。
- **沙箱与生产共用同一套代码**，隔离靠独立数据库、独立密钥目录、独立凭证环境标识，
  不靠“部署到不同机器”。

## 部署侧必须做的事

上线前逐条确认（对应规格 17 / 24）：

1. 生产环境配置文件中的 `SESSION_SECRET`、`SECRETBOX_KEY`、`LICENSE_HMAC_PEPPER`、`BACKUP_ENCRYPTION_KEY`
   全部替换为随机值，且四把密钥互相独立；`DEV_MAIL_SINK=false`；`SIGNING_KEY_DIR` 不是 `.keys`。配置变量见根目录的 `server.env.template`。
   不满足时进程会拒绝启动，这是故意的。
2. PostgreSQL 只监听回环或可信内网，不暴露公网。
3. 反向代理启用 HTTPS 与 HSTS；Cookie 的 `Secure` 属性依赖 `APP_BASE_URL` 的协议。
4. `/metrics` 只对内网监控开放（应用层 Bearer 令牌 + 反代层 deny）。
5. 管理员账号开启 MFA；高权限账号必须开启。
6. Webhook 端点只配置可信域名；出站请求已强制 SSRF 校验，但域名本身被攻陷不在防护范围内。
7. 签名私钥与备份解密密钥在服务器之外保留离线副本（见
   [`docs/SERVER-RESTORE.md`](docs/SERVER-RESTORE.md) 与
   [`docs/DEPLOYMENT-TUTORIAL.md`](docs/DEPLOYMENT-TUTORIAL.md) 第 7 节）。

## 依赖漏洞

```bash
npm audit --omit=dev        # 生产依赖
npm audit                   # 含开发依赖
```

截至 2026-12-16，当前锁文件的 `npm audit` 与 `npm audit --omit=dev` 均为 0 条漏洞。依赖升级后应重新运行这两项检查，升级策略见 `docs/operations.md` §3。

## 审计日志

所有管理写操作写 `audit_logs`（操作者、角色、组织、时间、来源 IP、User-Agent、request_id、
目标对象、动作、结果、变更前后差异；敏感字段脱敏）。日志为追加式写入，普通管理员无权修改或删除。
