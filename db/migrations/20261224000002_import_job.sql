-- migrate:up

-- OKF imports run in the background, one per tenant at a time. A job is named by the bundle it imports (bundle_hash),
-- so the same bundle sent again picks up its job where it stopped instead of writing its concepts twice.
-- The caller's token is never stored: a job runs in the process that took it (runner), which beats heartbeat_at while
-- it runs. A running job whose heartbeat stopped is interrupted, and waits for its bundle to be sent again.
create table import_job (
  id            uuid primary key,
  tenant        text not null check (length(tenant) between 1 and 300),
  bundle_hash   text not null,
  status        text not null check (status in ('running', 'done', 'failed', 'interrupted')),
  total         integer not null check (total >= 0),
  linked        integer not null default 0 check (linked >= 0),
  error         text,
  runner        uuid not null,
  heartbeat_at  timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  unique (tenant, bundle_hash),
  unique (tenant, id)
);

create unique index import_job_one_running on import_job (tenant) where status = 'running';

-- One row per concept a job has begun. outcome is null while its memory is being written; memory_id is the memory
-- it was written as (created) or already was (existing).
create table import_concept (
  tenant      text not null,
  job         uuid not null,
  path        text not null,
  outcome     text check (outcome in ('created', 'existing', 'skipped')),
  memory_id   text,
  reason      text,
  started_at  timestamptz not null default now(),
  primary key (job, path),
  foreign key (tenant, job) references import_job (tenant, id) on delete cascade
);

-- migrate:down
drop table import_concept;
drop table import_job;
