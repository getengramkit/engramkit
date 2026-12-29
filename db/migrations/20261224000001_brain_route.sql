-- migrate:up

-- Where a hosted brain's OpenBrain moved to. A brain is at its OPENBRAIN_URL_TEMPLATE address until the control plane
-- rebuilds it somewhere new (an upgrade onto a new image); then its row here holds the new address. Links, lineage
-- and working memory stay filed under the template address, so a move keeps what was learned.
create table brain_route (
  brain          text primary key check (brain ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  openbrain_url  text not null check (openbrain_url ~ '^https?://'),
  moved_at       timestamptz not null default now()
);

-- migrate:down
drop table brain_route;
