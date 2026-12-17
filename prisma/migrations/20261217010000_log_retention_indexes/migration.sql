-- Keep these statements outside an explicit transaction so large existing log tables can
-- remain writable during index construction. If interrupted, drop any invalid index
-- concurrently before retrying this migration. If Prisma marks this migration failed (for
-- example, the API index succeeded and the audit index failed), connect to the same schema
-- and run:
--   DROP INDEX CONCURRENTLY IF EXISTS idx_api_logs_created;
--   DROP INDEX CONCURRENTLY IF EXISTS idx_audit_created;
-- then run `npx prisma migrate resolve --rolled-back 20261217010000_log_retention_indexes
-- --config prisma7.config.ts` and retry `npx prisma migrate deploy --config prisma7.config.ts`.
CREATE INDEX CONCURRENTLY idx_api_logs_created
  ON api_request_logs (created_at ASC);

CREATE INDEX CONCURRENTLY idx_audit_created
  ON audit_logs (created_at ASC);
