-- 旧作业缺少备份时点的统计与策略，保留 NULL，恢复演练单独标明对账范围。
ALTER TABLE backup_jobs
  ADD COLUMN snapshot_tables integer,
  ADD COLUMN snapshot_licenses bigint,
  ADD COLUMN target_mode backup_target_mode,
  ADD COLUMN required_success_count integer;

ALTER TABLE backup_job_targets
  ADD COLUMN policy_priority integer,
  ADD COLUMN policy_required boolean;
