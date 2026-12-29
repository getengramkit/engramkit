-- migrate:up

-- A person's link from one hosted brain to another brain their address also reaches: their agent, recalling in the
-- first, also searches the second, read-only, with a client token of their own account there. The control plane
-- makes each link and its token; engramkit keeps the token sealed (LINK_TOKEN_KEY) and nothing of the other brain's
-- memories but the ids each search returned (link_access).
create table brain_link (
  id             uuid primary key,
  -- The person's tenant in the brain that recalls: its OpenBrain URL as engramkit files it, '#', their account.
  tenant         text not null check (length(tenant) between 1 and 300),
  brain          text not null check (brain ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  target         text not null check (target ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  -- The person's account in the target brain, which its searches are metered to.
  target_account text not null check (length(target_account) between 1 and 100),
  label          text not null check (length(label) between 1 and 80),
  -- Null once the link has ended.
  token          text,
  created_at     timestamptz not null default now(),
  ended_at       timestamptz,
  end_reason     text check (end_reason in ('revoked', 'refused', 'replaced', 'brain-deleted')),
  constraint brain_link_other check (brain <> target),
  constraint brain_link_ended check ((ended_at is null) = (end_reason is null) and (ended_at is null) = (token is not null))
);

create unique index brain_link_live on brain_link (tenant, target) where ended_at is null;
create index brain_link_target on brain_link (target) where ended_at is null;

-- One row per search of a linked brain that answered: when, and the ids of the memories it returned. Never the query.
create table link_access (
  link     uuid not null references brain_link (id) on delete cascade,
  at       timestamptz not null default now(),
  memories text[] not null
);

create index link_access_link_at on link_access (link, at desc);

-- migrate:down
drop table link_access;
drop table brain_link;
