-- migrate:up

-- An address a hosted brain's owner chose, /b/<alias>/, beside the brain's random one. retired_at is null for the
-- brain's alias in use; a changed or removed alias keeps it set and still reaches the brain for the grace period
-- (ALIAS_GRACE_DAYS in src/routes.ts), so no other brain can take it until the period has run out.
create table brain_alias (
  alias       text primary key check (alias ~ '^[a-z][a-z0-9-]{1,30}[a-z0-9]$'),
  brain       text not null check (brain ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  created_at  timestamptz not null default now(),
  retired_at  timestamptz
);
create index brain_alias_brain on brain_alias (brain);
create unique index brain_alias_in_use on brain_alias (brain) where retired_at is null;

-- migrate:down
drop table brain_alias;
