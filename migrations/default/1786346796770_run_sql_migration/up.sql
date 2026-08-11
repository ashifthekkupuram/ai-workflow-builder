create view org_usage_summary as
select
  o.id as org_id,
  o.quota_limit,
  o.quota_used,
  count(distinct wr.id) filter (where wr.started_at >= date_trunc('month', now())) as runs_this_month,
  avg(extract(epoch from (wr.finished_at - wr.started_at))) filter (where wr.finished_at is not null) as avg_run_duration_seconds
from organizations o
left join workflow_runs wr on wr.org_id = o.id
group by o.id;
