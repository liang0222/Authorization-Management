#!/usr/bin/env bash
# 单独创建沙箱库并迁移，只有本次新建的库才会初始化演示数据。
# 先执行 npm ci，再通过环境设置 SANDBOX_DB_HOST_URL（含账号口令的 PostgreSQL 根地址）。
# 可选 SANDBOX_DB_NAME、SANDBOX_PG_CONTAINER、SIGNING_KEY_DIR 和 BACKUP_LOCAL_DIR。
set -euo pipefail
set +x

die() { printf '沙箱部署中止，%s\n' "$*" >&2; exit 1; }
[[ "${RESET:-0}" == 0 ]] || die "此脚本保留现有沙箱数据，请改用单独的新空库"
[[ "${DEPLOYMENT_ENV:-sandbox}" == sandbox ]] || die "请在独立的沙箱环境中执行"
[[ -n "${SANDBOX_DB_HOST_URL:-}" ]] || die "请设置 SANDBOX_DB_HOST_URL，使用容器映射的本机回环地址，无需填写库名"

cd "$(dirname "${BASH_SOURCE[0]}")/.."
PROJECT_DIR="$(pwd -P)"
[[ -x node_modules/.bin/prisma && -x node_modules/.bin/tsx ]] || die "请先安装项目依赖 npm ci --include=dev"
CONTAINER="${SANDBOX_PG_CONTAINER:-licensing-pg}"
DB_NAME="${SANDBOX_DB_NAME:-licensing_sandbox}"
[[ "$DB_NAME" =~ ^[a-z_][a-z0-9_]{0,62}$ && "$DB_NAME" != licensing && "$DB_NAME" != postgres && "$DB_NAME" != template* ]] || die "需要独立的沙箱数据库名"
[[ "$CONTAINER" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die "容器名无效"

mapfile -d '' -t settings < <(node - "$DB_NAME" <<'NODE'
try {
  const db = new URL(process.env.SANDBOX_DB_HOST_URL);
  const user = decodeURIComponent(db.username);
  const password = decodeURIComponent(db.password);
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !['localhost', '127.0.0.1'].includes(db.hostname) ||
      !user || !password || !['', '/'].includes(db.pathname) || db.search || db.hash ||
      ['local_dev_placeholder_only', 'licensing_dev_pw', 'REPLACE_DB_PASSWORD'].includes(password)) throw Error();
  db.pathname = '/' + process.argv[2];
  db.search = '?schema=public';
  process.stdout.write([db.href, user, password, db.port || '5432'].join('\0') + '\0');
} catch {
  process.exitCode = 1;
}
NODE
)
[[ "${#settings[@]}" == 4 ]] || die "SANDBOX_DB_HOST_URL 格式或凭据无效"
export LICENSE_DB_URL="${settings[0]}"
DB_USER="${settings[1]}"
DB_PASSWORD="${settings[2]}"
DB_PORT="${settings[3]}"
unset settings SANDBOX_DB_HOST_URL SEED_CORE_ADMIN_PASSWORD ALLOW_DEMO_SEED
[[ "${SANDBOX_DB_USER:-$DB_USER}" == "$DB_USER" ]] || die "SANDBOX_DB_USER 与地址中的数据库用户不一致"
docker port "$CONTAINER" 5432/tcp | grep -Fx "127.0.0.1:$DB_PORT" >/dev/null || die "容器端口与沙箱连接地址不一致"

export DEPLOYMENT_ENV=sandbox SEED_CREDENTIAL_ENVIRONMENT=sandbox
SIGNING_KEY_DIR="$(realpath -m -- "${SIGNING_KEY_DIR:-.keys-sandbox}")"
BACKUP_LOCAL_DIR="$(realpath -m -- "${BACKUP_LOCAL_DIR:-.backups-sandbox}")"
export SIGNING_KEY_DIR BACKUP_LOCAL_DIR
[[ "$SIGNING_KEY_DIR" != "$PROJECT_DIR/.keys" && "$SIGNING_KEY_DIR" != "$PROJECT_DIR/.keys-prod" &&
   "$BACKUP_LOCAL_DIR" != "$PROJECT_DIR/.backups" && "$BACKUP_LOCAL_DIR" != "$PROJECT_DIR/.backups-prod" &&
   "$BACKUP_LOCAL_DIR" != "$SIGNING_KEY_DIR" ]] || die "沙箱私钥和备份必须使用独立目录"

# 检查与建库只通过同一容器的维护库执行。使用 createdb 让 PostgreSQL 处理标识符引用。
pg_exec() {
  PGPASSWORD="$DB_PASSWORD" docker exec -i -e PGPASSWORD "$CONTAINER" "$1" \
    -w -h 127.0.0.1 -U "$DB_USER" "${@:2}"
}
exists="$(pg_exec psql -X -d postgres -v ON_ERROR_STOP=1 -Atqc "SELECT EXISTS(SELECT FROM pg_database WHERE datname='$DB_NAME')")"
case "$exists" in
  f)
    [[ -n "${LICENSE_HMAC_PEPPER:-}" ]] || die "请传入沙箱服务的 LICENSE_HMAC_PEPPER，使演示授权与运行实例一致"
    (umask 077 && mkdir -p -- "$SIGNING_KEY_DIR" "$BACKUP_LOCAL_DIR")
    [[ -w "$SIGNING_KEY_DIR" && -w "$BACKUP_LOCAL_DIR" ]] || die "沙箱目录不可写"
    pg_exec createdb --maintenance-db=postgres --template=template0 "$DB_NAME"
    ;;
  t) printf '已有沙箱库 %s，仅应用迁移。\n' "$DB_NAME" ;;
  *) die "无法确认沙箱库状态" ;;
esac
unset DB_PASSWORD

node_modules/.bin/prisma generate --config prisma7.config.ts
node_modules/.bin/prisma migrate deploy --config prisma7.config.ts
if [[ "$exists" == f ]]; then
  NODE_ENV=development SEED_MODE=full npm run db:seed
fi
printf '沙箱数据库 %s 已就绪。启动前请核对沙箱环境文件与签名目录。\n' "$DB_NAME"
