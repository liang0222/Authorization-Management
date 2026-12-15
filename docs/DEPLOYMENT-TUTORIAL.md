# 授权系统部署教程

本文说明如何在一台 Linux 服务器上从 GitHub 部署全新生产实例，创建首位管理员并完成业务验收。systemd 方案使用部署脚本生成生产配置、管理 PostgreSQL 16 容器、执行数据库迁移与核心首启。Docker Compose 是另一条独立路线，见第 10 节。

已有生产数据库的版本更新请按第 9 节操作。换服务器或恢复数据库快照时，请先读[服务器恢复手册](SERVER-RESTORE.md)和[部署参考手册](DEPLOY-v15.md)。部署脚本不迁移旧服务器的业务数据或密钥。

## 1. 准备服务器

- Debian 12/13 或兼容 Linux，root/sudo 权限，能访问 GitHub 和软件源。
- 建议至少 2 vCPU、4 GiB 内存和 40 GiB 磁盘。低内存主机应配置 swap，首次构建会占用较多内存。
- 安装 Node.js 22 或更高版本、npm 10 或更高版本、Docker、Git、curl、OpenSSL、nginx，以及 PostgreSQL 16 客户端工具。系统服务账号也须能执行 Node.js 和 npm，应用用户运行备份时须能执行 pg_dump。
- 一个指向服务器公网 IP 的域名。脚本要求使用 HTTPS 根地址。上线前准备好该域名，80/443 端口要能从公网访问。
- 一套与任何现有安装无关的管理员邮箱和强口令。口令按应用策略至少 10 个字符并包含字母和数字。
- 部署脚本需要 root 权限安装 systemd 单元。以下命令按 root shell 编写，普通登录账号先运行 sudo -i。

先安装常用系统包、Node.js 和 Docker。PostgreSQL 客户端须为 16 主版本，宿主机运行备份任务的服务账号也要能执行它。

~~~bash
apt-get update
apt-get install -y git curl ca-certificates openssl nginx

curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node -v
npm -v
docker --version || curl -fsSL https://get.docker.com | sh
systemctl enable --now docker
~~~

先按 [PostgreSQL 官方 Debian 安装说明](https://www.postgresql.org/download/linux/debian/) 添加官方 PGDG 仓库，再安装 16 主版本客户端。生产备份由应用服务调用宿主机上的 PostgreSQL 工具。确认 DNS 和防火墙已允许 SSH、HTTP 与 HTTPS。不要将 PostgreSQL 端口开放到公网。

~~~bash
apt-get install -y postgresql-client-16
pg_dump --version
~~~

## 2. 获取代码

仓库目前公开，可直接使用 HTTPS 克隆。公开仓库不需要在服务器上配置个人访问令牌。

~~~bash
mkdir -p /opt/licensing
git clone https://github.com/liang0222/Authorization-Management.git /opt/licensing/app
cd /opt/licensing/app
git log --oneline -1
~~~

## 3. 配好域名

给服务域名添加指向服务器的 A 记录，并确认 DNS 查询 license.example.com 返回服务器 IP。下面所有 license.example.com 都换成实际域名。反向代理在第 6 节配置，先确保公网可访问 80 与 443 端口。

## 4. 部署 systemd 生产实例并创建管理员

执行脚本前，确认目标机上没有同名的旧数据库容器或数据卷。如果已有安装，请跳到第 9 节。

~~~bash
set -euo pipefail
umask 077
cd /opt/licensing/app
APP_BASE_URL=https://license.example.com ./scripts/deploy-bootstrap.sh --with-docker-pg --init-core
~~~

按提示输入管理员邮箱和口令。口令在提示时读取，不回显到终端，也不写入命令历史。不要在 shell 命令里直接附上口令。

该脚本面向新空库，会为此安装创建 /etc/licensing-saas/production.env，现场生成数据库口令、会话与数据加密密钥，配置 systemd 服务用户和目录，然后执行 npm ci、Prisma Client 生成、数据库迁移、生产构建、核心首启与服务探测。新建配置的权限是 0600。生产密钥和签名私钥位于 /var/lib/licensing-saas/ 下的独立目录，部署前后都应将该目录与环境文件纳入离线保护。

脚本会在数据库中只建一个组织、一个 owner 管理员、产品与套餐骨架以及一把组织级签名密钥。它不会添加客户、授权、设备、演示用户或产品 API 凭证，不会清空已有数据。core 首启会检查目标库尚未初始化，已初始化的库不能重复首启。

生产身份下的默认种子模式是受保护的全量演示种子。部署脚本的 --init-core 会显式选择只用于空库的 core 模式，不需要设置 ALLOW_DEMO_SEED。不要在生产已有库执行不带 SEED_MODE=core 的 npm run db:seed，它会清空业务表并灌入演示数据。

脚本完成后，生产环境文件位于 /etc/licensing-saas/production.env，服务名为 licensing-saas，应用默认只监听 127.0.0.1:3100，PostgreSQL 默认容器名为 licensing-pg、仅映射到本机回环地址。

运行生产配置检查，期望 9 项全部通过：

~~~bash
cd /opt/licensing/app
npm run check:prod-env -- --env-file /etc/licensing-saas/production.env
~~~

此检查只报配置结论，不显示密钥本身。忘记或改动生产密钥可能导致会话、数据解密或授权验签中断。数据库迁移、密钥目录与服务账号权限有问题时，先查看 journalctl -u licensing-saas -n 100 --no-pager。

## 5. 检查本机服务

~~~bash
systemctl is-active licensing-saas
curl -i http://127.0.0.1:3100/health/live
curl -i http://127.0.0.1:3100/health/ready
curl -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/login
curl -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/
~~~

预期服务为 active；/health/live 与 /health/ready 返回 200；/login 返回 200；/ 返回 307 并转到 /app/dashboard。ready 应报告数据库和当前签名私钥均可用。部署脚本也会检查就绪、存活和登录页面。

## 6. 配置 nginx 与 HTTPS

让 nginx 将 HTTP 请求反代到仅绑定回环的应用。以下是基础配置，替换域名后放入 nginx 对应站点配置目录：

~~~nginx
server {
    listen 80;
    server_name license.example.com;

    client_max_body_size 20m;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
~~~

校验配置并申请证书：

~~~bash
nginx -t && systemctl enable --now nginx
apt-get install -y certbot python3-certbot-nginx
certbot --nginx -d license.example.com
~~~

然后从浏览器打开 https://license.example.com/login，使用部署时设置的邮箱和口令登录。部署启动使用的 APP_BASE_URL 已是该 HTTPS 根地址，因此无需改成 HTTP，也不要让代理覆盖应用下发的 X-Frame-Options 响应头。

## 7. 完成首次业务设置

核心首启只有组织、产品和套餐骨架。登录后台后，先为将要接入的产品创建产品 API 凭证，配置公开 API 根地址并阅读开发者中心的接入说明。然后新建客户，签发一份测试授权，使用 SDK 示例或真实客户端完成挑战、激活和心跳，再到后台核对设备记录并执行解绑。产品 API 凭证与签名私钥必须按客户端的接入类型安全配置，不能把后台会话或管理口令放入客户端。

先在“系统设置 → 备份与灾备”配置本地目标、至少一项独立异地备份目标和策略，再手动运行一次备份并检查作业结果。离机保存 PostgreSQL 快照、当前部署的签名密钥、备份加密密钥与环境配置，并演练向独立空库恢复。systemd 实例的密钥目录和配置文件分别在 /var/lib/licensing-saas/ 与 /etc/licensing-saas/production.env。恢复流程见[服务器恢复手册](SERVER-RESTORE.md)。生产环境下，非回环 HTTP 备份目标还需逐项审核明文传输设置，默认应使用 HTTPS、SFTP 或其他加密通道。

生产邮件投递当前未配置。DEV_MAIL_SINK=false 时，忘记密码接口会返回统一结果，不会实际发送重置邮件。首次运营请保存好管理员口令并设置 MFA。需要正式邮箱找回时，另行接入并验证邮件服务。

## 8. 上线验收

- [ ] systemctl is-active licensing-saas 返回 active，生产环境自检 9 项通过。
- [ ] https://license.example.com/health/ready 返回 200，检查项中的 database 与 signing_keys 都为 null。
- [ ] 管理员能通过 HTTPS 登录，组织、产品和套餐显示正确。
- [ ] 客户和授权列表初始为空。后台创建一名测试客户并签发一份测试授权。
- [ ] 客户端完成挑战激活、心跳与解绑，后台能看到激活设备和事件。
- [ ] 本地备份和独立异地备份目标均成功运行，并按恢复手册完成隔离恢复验证。
- [ ] /metrics 未对公网匿名开放，PostgreSQL 只绑定回环，数据库没有公网监听。
- [ ] 生产环境不含演示用户或演示业务数据。

## 9. 更新已有 systemd 实例

这条路径适用于该部署脚本管理的现有实例，并沿用原 PostgreSQL 数据、环境文件和签名私钥。升级前先用已配置的备份流程完成数据库与签名材料的离机备份，确认能从快照恢复。不要删除 /etc/licensing-saas/production.env、/var/lib/licensing-saas/ 或原数据库卷。

进入原项目目录后取回代码，并运行原部署脚本。升级不要传 --init-core、--restore-dump 或额外 seed 命令：

~~~bash
cd /opt/licensing/app
docker exec licensing-pg pg_dump -U licensing -d licensing -Fc > /opt/licensing/pre-upgrade-$(date +%F).dump
git pull --ff-only
./scripts/deploy-bootstrap.sh
~~~

部署脚本沿用原环境文件，在原库上执行未应用的 Prisma 迁移、安装依赖、生成 Prisma Client、构建、检查数据库中的活动密钥与现有私钥匹配，再重启服务并检查就绪状态。运行用户须能访问原签名密钥目录。看到 ready 200 并复核后台后，再结束升级窗口。

此版本要求客户端 API 凭证显式拥有对应的 scope。数据库迁移会为已经拥有 `activation:create` 的凭证补齐其原有生命周期需要的心跳、解绑和权限读取 scope，以保持既有设备流程。离线授权签发使用独立的 `offline:grant` 权限，不会由迁移自动开启。升级后请在“开发者中心 → API 凭证”核对仍需要签发离线文件的客户端，并由管理员显式授予该 scope。

若 GitHub 仓库克隆使用了指定分支或固定提交，先按发布流程确认目标提交，再快进更新代码。部署脚本不会自动回滚已执行的数据库迁移。代码回退只有在迁移与旧应用兼容时才适用；不可逆迁移应按快照恢复流程还原到新的空库，再将应用切到恢复后的库并核验数据。详细步骤见[部署参考手册](DEPLOY-v15.md)与[服务器恢复手册](SERVER-RESTORE.md)。

## 10. Docker Compose 独立部署

Docker Compose 使用项目根目录的 .env 为 Compose 插值和容器提供配置。该文件不应提交到 Git。先生成一份含独立高熵数据库口令和应用密钥的环境文件，数据库口令采用十六进制字符以避免 URL 连接串转义错误。以下命令会为这次全新部署分别生成五个值。将实际 HTTPS 域名填入 APP_BASE_URL 与 PUBLIC_API_BASE_URL。部署后保留数据库卷、签名密钥卷与备份卷。

~~~bash
cd /opt/licensing/app
umask 077
{
  printf '%s\n' \
    'APP_BASE_URL=https://license.example.com' \
    'PUBLIC_API_BASE_URL=https://license.example.com/api/v1' \
    'POSTGRES_USER=licensing' \
    'POSTGRES_DB=licensing'
  printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  printf 'SESSION_SECRET=%s\n' "$(openssl rand -hex 32)"
  printf 'LICENSE_HMAC_PEPPER=%s\n' "$(openssl rand -hex 32)"
  printf 'SECRETBOX_KEY=%s\n' "$(openssl rand -hex 32)"
  printf 'BACKUP_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)"
} > .env
chmod 600 .env
docker compose build app

read -r -p '管理员邮箱：' SEED_CORE_ADMIN_EMAIL
IFS= read -r -s -p '管理员口令：' SEED_CORE_ADMIN_PASSWORD
printf '\n'
export SEED_CORE_ADMIN_EMAIL SEED_CORE_ADMIN_PASSWORD
docker compose --profile bootstrap run --rm -e SEED_CORE_ADMIN_EMAIL -e SEED_CORE_ADMIN_PASSWORD seed
unset SEED_CORE_ADMIN_EMAIL SEED_CORE_ADMIN_PASSWORD
docker compose up -d app
~~~

Compose 的首启 seed 服务先等待 PostgreSQL 健康并完成迁移，再执行 core 初始化。只有全新空库运行这一遍。完成后按第 6 节配置 HTTPS 反向代理，将 upstream 端口从 systemd 示例中的 3100 改为 Compose 默认的 3200。健康探测可从主机运行 curl -i http://127.0.0.1:3200/health/ready。再验证登录、签发与备份。Compose 使用自身的服务名、端口与持久卷，不要和 systemd 安装共用数据库或密钥目录。

## 11. 日常运维与排障

~~~bash
systemctl restart licensing-saas
journalctl -u licensing-saas -f
journalctl -u licensing-saas --since today
docker logs licensing-pg --tail 50
~~~

上面的 systemd 命令只用于 systemd 安装。Compose 实例使用以下命令查看状态、日志和重启应用：

~~~bash
docker compose ps
docker compose logs --tail 100 app postgres
docker compose restart app
~~~

| 现象 | 检查方向 |
| --- | --- |
| 脚本报告数据库无法连接 | 检查容器状态、生产环境文件中的数据库地址与凭据，并确认端口仍是回环映射。 |
| /health/ready 为 503，database 检查失败 | 检查 PostgreSQL 日志、连接配置和数据库可用性。 |
| /health/ready 为 503，signing_keys 检查失败 | 确认组织级签名私钥目录被恢复，且服务账号可读取数据库引用的当前私钥。 |
| 升级后 systemd 重启失败 | 查看 journal 中的配置检查、数据库迁移与服务账号权限提示。保留原环境文件、私钥目录和快照。 |
| 登录成功但 forgot password 无邮件 | 邮件投递未配置。生产 forgot password 不会把重置链接返回给浏览器。 |
| 管理员密码遗失 | 先确认管理员身份并按受控的恢复流程修改凭据，不要通过公开演示种子重置生产库。 |

发布、保留策略和事件处理见[运行与维护手册](operations.md)。新服务器数据恢复见[服务器恢复手册](SERVER-RESTORE.md)。
