-- migrate:up

-- When the account that sent the bundle (the job's tenant) confirmed that it has the right to copy it into the brain and
-- is responsible for it. Null for an import sent before that was asked.
alter table import_job add column confirmed_at timestamptz;

-- migrate:down
alter table import_job drop column confirmed_at;
