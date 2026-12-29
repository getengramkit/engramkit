-- migrate:up

-- What each caller of each OpenBrain did, by the hour, for billing: memories added (remembered, superseded or
-- imported), searches (recalls), and the UTF-8 bytes of the added memories' titles and content. account is the
-- signed-in account, or the app whose key acted for an end user; end_user is the app's own id for that end user,
-- '' when none. A row is added to as calls come in, so the current hour's counts still grow.
create table usage (
  hour         timestamptz not null,
  brain        text not null,
  account      text not null,
  end_user     text not null default '',
  adds         bigint not null default 0,
  searches     bigint not null default 0,
  bytes_added  bigint not null default 0,
  primary key (brain, hour, account, end_user)
);

-- migrate:down
drop table usage;
