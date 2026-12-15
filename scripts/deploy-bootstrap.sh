#!/usr/bin/env bash
# systemd 单机部署。在项目目录用 root 执行。
#   APP_BASE_URL=https://app.example.com ./scripts/deploy-bootstrap.sh --with-docker-pg --init-core
#   ./scripts/deploy-bootstrap.sh                       已有实例升级，使用原环境文件
#   ./scripts/deploy-bootstrap.sh --restore-dump=/tmp/licensing.dump
#   ./scripts/deploy-bootstrap.sh --only=build          只安装依赖并构建，可用普通用户
#   ./scripts/deploy-bootstrap.sh --only=systemd        使用现有构建，安装单元并验证
#   --skip-db            使用现有库，跳过迁移
#   --init-core          迁移后初始化空库，交互输入管理员邮箱和口令
#   --non-interactive    从临时环境 SEED_CORE_ADMIN_EMAIL 和 SEED_CORE_ADMIN_PASSWORD 取值
#   --with-docker-pg     管理回环地址上的 PostgreSQL 16 容器
#   --pg-container=名称  默认 licensing-pg。恢复只接受该容器中的空库和 custom 格式文件
#   --env-file=路径      默认 /etc/licensing-saas/production.env
#   --service-name=名称  默认 licensing-saas。--force 可接管其他目录的同名单元
#   --bind=地址 --port=端口    默认 127.0.0.1 和 3100
set -euo pipefail
set +x

die() { printf '部署中止，%s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*"; }

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ENV_FILE=/etc/licensing-saas/production.env
SERVICE_NAME=licensing-saas
PORT="${APP_PORT:-3100}"
BIND="${APP_BIND:-127.0.0.1}"
PG_CONTAINER="${PG_CONTAINER:-licensing-pg}"
ONLY=all
FORCE=0
SKIP_DB=0
WITH_DOCKER_PG=0
INIT_CORE=0
NON_INTERACTIVE=0
RESTORE_DUMP=''

# 只把口令传给一次性 seed，依赖安装、构建和常驻服务均无需此变量。
admin_email="${SEED_CORE_ADMIN_EMAIL:-}"
admin_password="${SEED_CORE_ADMIN_PASSWORD:-}"
unset SEED_CORE_ADMIN_EMAIL SEED_CORE_ADMIN_PASSWORD SEED_MODE ALLOW_DEMO_SEED LICENSE_DB_URL

for arg in "$@"; do
  case "$arg" in
    --only=*)          ONLY="${arg#*=}" ;;
    --skip-db)         SKIP_DB=1 ;;
    --init-core)       INIT_CORE=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    --with-docker-pg)  WITH_DOCKER_PG=1 ;;
    --restore-dump=)   die "--restore-dump 需要备份文件路径" ;;
    --restore-dump=*)  RESTORE_DUMP="$(realpath -- "${arg#*=}")" ;;
    --keep-schema)     : ;;  # 兼容旧参数，恢复始终要求空库
    --port=*)          PORT="${arg#*=}" ;;
    --bind=*)          BIND="${arg#*=}" ;;
    --env-file=*)      ENV_FILE="${arg#*=}" ;;
    --service-name=*)  SERVICE_NAME="${arg#*=}" ;;
    --pg-container=*)  PG_CONTAINER="${arg#*=}" ;;
    --force)           FORCE=1 ;;
    -h|--help)         sed -n '2,/^set -e/{ /^#/s/^# *//p; }' "$0"; exit 0 ;;
    *)                 die "未知参数，请使用 --help 查看用法" ;;
  esac
done

case "$ONLY" in
  all|build|systemd) ;;
  *) die "--only 仅支持 all、build、systemd" ;;
esac
if [[ "$ONLY" != all || "$SKIP_DB" == 1 ]]; then
  [[ "$INIT_CORE" == 0 && -z "$RESTORE_DUMP" && "$WITH_DOCKER_PG" == 0 ]] ||
    die "分段执行和 --skip-db 不能同时请求数据库操作"
fi
if [[ -n "$RESTORE_DUMP" ]]; then
  [[ "$INIT_CORE" == 0 ]] || die "恢复旧库和 --init-core 不能一起执行"
  [[ -f "$RESTORE_DUMP" && "$(head -c 5 "$RESTORE_DUMP")" == PGDMP ]] || die "需要 PostgreSQL custom 格式备份"
fi
if [[ "$INIT_CORE" == 1 && ( -z "$admin_email" || -z "$admin_password" ) ]]; then
  [[ "$NON_INTERACTIVE" == 0 && -t 0 ]] || die "请临时设置 SEED_CORE_ADMIN_EMAIL 和 SEED_CORE_ADMIN_PASSWORD"
fi

ENV_FILE="$(realpath -m -- "$ENV_FILE")"
cd "$PROJECT_DIR"
[[ -f package-lock.json && -f prisma7.config.ts ]] || die "项目文件不完整"
NODE_BIN="$(command -v node)" || die "请安装 Node.js 22 或更高版本"
NPM_BIN="$(command -v npm)" || die "请安装 npm"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die "需要 Node.js 22 或更高版本"

if [[ "$ONLY" != build ]]; then
  [[ "$(id -u)" == 0 ]] || die "安装 systemd 单元需要 root"
  [[ "$SERVICE_NAME" =~ ^[a-zA-Z][a-zA-Z0-9_.-]*$ && "$PG_CONTAINER" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die "服务名或容器名格式错误"
  [[ "$PORT" =~ ^[1-9][0-9]{0,4}$ && "$PORT" -le 65535 && "$BIND" =~ ^[a-zA-Z0-9.:_-]+$ ]] || die "监听地址或端口格式错误"
  UNIT_PATH="/etc/systemd/system/$SERVICE_NAME.service"
  SERVICE_USER="$SERVICE_NAME"
  if [[ -f "$UNIT_PATH" ]]; then
    previous_dir="$(systemctl show "$SERVICE_NAME" -p WorkingDirectory --value)"
    [[ "$FORCE" == 1 || "$previous_dir" == "$PROJECT_DIR" ]] || die "同名单元已指向其他目录。请更换 --service-name，接管时使用 --force"
    SERVICE_USER="$(systemctl show "$SERVICE_NAME" -p User --value)"
    SERVICE_USER="${SERVICE_USER:-root}"
  fi
fi

if [[ "$ONLY" != systemd ]]; then
  say "安装锁定依赖并生成 Prisma Client"
  npm ci --include=dev --no-audit --no-fund
  node_modules/.bin/prisma generate --config prisma7.config.ts
  if [[ "$ONLY" == build ]]; then
    npm run build
    exit 0
  fi
else
  [[ -s .next/BUILD_ID && -x node_modules/.bin/tsx ]] || die "请先完成构建"
fi

# 仅首台新容器可生成随机凭据。恢复和升级需要原密钥及数据库配置。
if [[ ! -f "$ENV_FILE" ]]; then
  [[ "$INIT_CORE" == 1 && "$WITH_DOCKER_PG" == 1 ]] || die "请先准备原环境文件或按 server.env.template 配置 $ENV_FILE"
  [[ "${APP_BASE_URL:-}" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] || die "请设置 APP_BASE_URL 为对外 HTTPS 根地址"
  docker info >/dev/null || die "Docker 未就绪"
  if docker container inspect "$PG_CONTAINER" >/dev/null 2>&1 || docker volume inspect "$PG_CONTAINER-data" >/dev/null 2>&1; then
    die "已有数据库容器或数据卷，请先恢复原环境文件"
  fi
  mkdir -p -- "$(dirname "$ENV_FILE")"
  node - "$ENV_FILE" "$SERVICE_NAME" <<'NODE'
const { randomBytes } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const generate = () => randomBytes(32).toString('base64url');
const data = '/var/lib/' + process.argv[3];
const origin = new URL(process.env.APP_BASE_URL).origin;
const values = {
  DEPLOYMENT_ENV: 'production',
  LICENSE_DB_URL: 'postgresql://licensing:' + generate() + '@127.0.0.1:55432/licensing?schema=public',
  SIGNING_KEY_DIR: data + '/keys-prod', BACKUP_LOCAL_DIR: data + '/backups',
  APP_BASE_URL: origin, PUBLIC_API_BASE_URL: origin + '/api/v1', DEV_MAIL_SINK: 'false',
  SESSION_SECRET: generate(), SECRETBOX_KEY: generate(),
  BACKUP_ENCRYPTION_KEY: generate(), LICENSE_HMAC_PEPPER: generate(),
  METRICS_TOKEN: generate(), BACKUP_PG_CLIENT: 'local',
};
const env = Object.entries(values).map(pair => pair.join('=')).join('\n') + '\n';
writeFileSync(process.argv[2], env, { mode: 0o600, flag: 'wx' });
NODE
  say "已生成独立数据库口令和生产密钥，请妥善备份 $ENV_FILE"
fi

# 使用与 check:prod-env 相同的解析器。只导入部署所需的字段，环境文件不会当作 shell 执行。
mapfile -d '' -t settings < <(node - "$ENV_FILE" <<'NODE'
const { readFileSync } = require('node:fs');
const { parse } = require('dotenv');
try {
  const env = parse(readFileSync(process.argv[2]));
  if (env.SEED_CORE_ADMIN_PASSWORD !== undefined || env.ALLOW_DEMO_SEED === 'true') throw Error();
  const db = new URL(env.LICENSE_DB_URL);
  const user = decodeURIComponent(db.username);
  const password = decodeURIComponent(db.password);
  const name = decodeURIComponent(db.pathname.slice(1));
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !db.hostname || !user || !password || !name ||
      /[=/]/.test(name) || [name, user, password].some(value => value.includes('\0')) ||
      ['local_dev_placeholder_only', 'licensing_dev_pw', 'REPLACE_DB_PASSWORD'].includes(password) ||
      (db.searchParams.get('schema') || 'public') !== 'public' ||
      ['host', 'hostaddr', 'port', 'database', 'dbname', 'user', 'password'].some(key => db.searchParams.has(key))) throw Error();
  const fields = ['DEPLOYMENT_ENV', 'SIGNING_KEY_DIR', 'BACKUP_LOCAL_DIR', 'SESSION_SECRET',
    'SECRETBOX_KEY', 'BACKUP_ENCRYPTION_KEY', 'LICENSE_HMAC_PEPPER', 'APP_BASE_URL'];
  if (fields.some(key => !env[key]?.trim()) || env.DEV_MAIL_SINK !== 'false' ||
      !['production', 'sandbox'].includes(env.DEPLOYMENT_ENV)) throw Error();
  if (env.NODE_ENV && env.NODE_ENV !== 'production') throw Error();
  const values = [env.LICENSE_DB_URL, env.DEPLOYMENT_ENV, env.SIGNING_KEY_DIR, env.BACKUP_LOCAL_DIR,
    user, password, name, db.hostname, db.port || '5432', env.LICENSE_HMAC_PEPPER];
  process.stdout.write(values.join('\0') + '\0');
} catch {
  process.exitCode = 1;
}
NODE
)
[[ "${#settings[@]}" == 10 ]] || die "检查环境文件中的 LICENSE_DB_URL、运行环境、独立目录和密钥，并移除临时 seed 变量"
export LICENSE_DB_URL="${settings[0]}" DEPLOYMENT_ENV="${settings[1]}"
SIGNING_KEY_DIR="$(realpath -m -- "${settings[2]}")"
BACKUP_LOCAL_DIR="$(realpath -m -- "${settings[3]}")"
export SIGNING_KEY_DIR BACKUP_LOCAL_DIR
PG_USER="${settings[4]}"
PG_PASS="${settings[5]}"
PG_DB="${settings[6]}"
PG_HOST="${settings[7]}"
PG_PORT="${settings[8]}"
export LICENSE_HMAC_PEPPER="${settings[9]}"
unset settings
if [[ "$DEPLOYMENT_ENV" == production ]]; then
  npm run check:prod-env -- --env-file "$ENV_FILE"
fi
[[ "$SIGNING_KEY_DIR" != "$PROJECT_DIR/.keys" && "$SIGNING_KEY_DIR" != "$BACKUP_LOCAL_DIR" ]] || die "密钥与备份需要独立目录"

# 仅为首次部署建立运行账号。已有目录保留原属主，以实际服务身份检查能否访问。
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  [[ ! -f "$UNIT_PATH" ]] || die "原服务账号不存在，请先恢复"
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
as_service() { runuser -u "$SERVICE_USER" -- "$@"; }
as_service test -r package.json || die "服务账号无法读取项目目录，请检查父目录权限"
as_service test -x "$NODE_BIN" && as_service test -x "$NPM_BIN" || die "请确认服务账号可以执行 Node.js 和 npm"
for data_dir in "$SIGNING_KEY_DIR" "$BACKUP_LOCAL_DIR"; do
  if [[ ! -d "$data_dir" ]]; then
    if [[ "$data_dir" == "$SIGNING_KEY_DIR" && "$INIT_CORE" == 0 ]]; then
      die "缺少签名私钥目录，请恢复原始签名私钥"
    fi
    install -d -m 0700 -o "$SERVICE_USER" -- "$data_dir"
  fi
  as_service test -w "$data_dir" && as_service test -x "$data_dir" || die "请检查服务账号对 $data_dir 的写入与访问权限"
done

if [[ "$WITH_DOCKER_PG" == 1 || -n "$RESTORE_DUMP" ]]; then
  [[ "$PG_HOST" == 127.0.0.1 || "$PG_HOST" == localhost ]] || die "容器操作要求 LICENSE_DB_URL 使用本机回环地址"
  if [[ "$WITH_DOCKER_PG" == 1 ]]; then
    if docker container inspect "$PG_CONTAINER" >/dev/null 2>&1; then
      docker start "$PG_CONTAINER" >/dev/null
    else
      POSTGRES_PASSWORD="$PG_PASS" docker run -d --name "$PG_CONTAINER" --restart unless-stopped \
        -p "127.0.0.1:$PG_PORT:5432" -e POSTGRES_USER="$PG_USER" -e POSTGRES_PASSWORD \
        -e POSTGRES_DB="$PG_DB" -v "$PG_CONTAINER-data:/var/lib/postgresql/data" postgres:16-alpine >/dev/null
    fi
  fi
  docker port "$PG_CONTAINER" 5432/tcp | grep -Fx "127.0.0.1:$PG_PORT" >/dev/null || die "容器映射与 LICENSE_DB_URL 不一致"
  pg_exec() {
    PGPASSWORD="$PG_PASS" docker exec -i -e PGPASSWORD "$PG_CONTAINER" "$1" \
      -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" "${@:2}"
  }
  for attempt in {1..60}; do
    if pg_exec psql -X -w -Atqc 'select 1' </dev/null >/dev/null 2>&1; then break; fi
    [[ "$attempt" != 60 ]] || die "未能连接容器内目标库，请检查服务状态及数据库配置"
    sleep 1
  done
fi

if [[ -n "$RESTORE_DUMP" ]]; then
  say "检查恢复目标是否为空库"
  empty="$(pg_exec psql -X -w -v ON_ERROR_STOP=1 -Atq <<'SQL'
SELECT NOT EXISTS (
  SELECT FROM pg_namespace n
  WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND (
    n.nspname <> 'public'
    OR EXISTS (SELECT FROM pg_class WHERE relnamespace = n.oid)
    OR EXISTS (SELECT FROM pg_type WHERE typnamespace = n.oid)
    OR EXISTS (SELECT FROM pg_proc WHERE pronamespace = n.oid)
  )
) AND NOT EXISTS (SELECT FROM pg_largeobject_metadata);
SQL
)"
  [[ "$empty" == t ]] || die "目标库已有对象，请创建新的空库用于恢复"
  pg_exec pg_restore -w --single-transaction --exit-on-error --no-owner --no-privileges < "$RESTORE_DUMP" ||
    die "恢复失败，停止部署。请核查备份与目标库状态"
fi
unset PG_PASS

if [[ "$ONLY" != systemd ]]; then
  if [[ "$SKIP_DB" == 0 ]]; then
    say "应用数据库迁移"
    node_modules/.bin/prisma migrate deploy --config prisma7.config.ts
  fi
  say "构建生产版本"
  npm run build
fi

if [[ "$INIT_CORE" == 1 ]]; then
  say "初始化空库的管理员、角色和签名密钥"
  if [[ -z "$admin_email" ]]; then
    read -r -p '管理员邮箱：' admin_email
    [[ -n "$admin_email" ]] || die "管理员邮箱必填"
  fi
  if [[ -z "$admin_password" ]]; then
    IFS= read -r -s -p '管理员口令：' admin_password
    printf '\n'
  fi
  SEED_MODE=core SEED_CORE_ADMIN_EMAIL="$admin_email" SEED_CORE_ADMIN_PASSWORD="$admin_password" \
    as_service "$NPM_BIN" run db:seed
  unset admin_email admin_password
fi

# 按服务账号核对现有密钥对。轮换和灾备恢复均由运营方显式执行。
say "检查活动和待启用签名密钥"
as_service "$NODE_BIN" --input-type=module <<'NODE'
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Client } from 'pg';
const client = new Client({ connectionString: process.env.LICENSE_DB_URL });
try {
  await client.connect();
  const { rows } = await client.query(
    "SELECT status, private_key_ref, public_key FROM signing_keys WHERE status IN ('active', 'staged')"
  );
  if (!rows.some(row => row.status === 'active')) {
    console.error('缺少活动签名密钥。仅全新空库可使用 --init-core，旧库请恢复原始密钥与数据。');
    process.exitCode = 1;
  }
  for (const row of rows) {
    const file = join(process.env.SIGNING_KEY_DIR, basename(row.private_key_ref));
    const privateKey = createPrivateKey(readFileSync(file));
    const key = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    if (!key.equals(row.public_key)) throw Error();
  }
} catch {
  console.error('请检查数据库连接、签名私钥读权限及其与原始公钥的匹配情况。');
  process.exitCode = 1;
} finally {
  await client.end();
}
NODE

# 只调整当前项目的构建缓存。已有签名和备份目录沿用原权限。
install -d -m 0750 -o "$SERVICE_USER" .next/cache
say "安装并启动 $SERVICE_NAME"
cat > "$UNIT_PATH" <<UNIT
[Unit]
Description=Licensing SaaS (Next.js) on $BIND:$PORT
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$PROJECT_DIR
Environment=NODE_ENV=production
Environment="PATH=$(dirname "$NODE_BIN"):$(dirname "$NPM_BIN"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
EnvironmentFile=$ENV_FILE
ExecStart="$NPM_BIN" run start -- -p $PORT -H $BIND
Restart=on-failure
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null
systemctl restart "$SERVICE_NAME"

say "检查服务和就绪状态"
PROBE_HOST="$BIND"
if [[ "$BIND" == *:* ]]; then PROBE_HOST="[$BIND]"; fi
status_code() {
  curl -s --max-time 5 -o /dev/null -w '%{http_code}' "http://$PROBE_HOST:$PORT$1" || true
}
for attempt in {1..30}; do
  if [[ "$(status_code /health/ready)" == 200 ]]; then break; fi
  [[ "$attempt" != 30 ]] || die "就绪检查未通过，请检查数据库、签名私钥及服务日志"
  sleep 1
done
systemctl is-active --quiet "$SERVICE_NAME" || die "systemd 服务未运行"
[[ "$(status_code /health/live)" == 200 && "$(status_code /login)" == 200 ]] || die "存活或登录页面检查失败"
say "$SERVICE_NAME 已通过就绪、存活与登录页面检查"
