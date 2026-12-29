-- migrate:up

-- Learned links between memories, one row per unordered pair (a < b) per tenant.
-- A tenant is one OpenBrain space as engramkit sees it: the OpenBrain URL and the signed-in account.
-- weight is the value at last_fired; readers apply decay from then (src/hebb.ts).
create table link (
  tenant      text not null check (length(tenant) between 1 and 300),
  a           text not null,
  b           text not null,
  weight      double precision not null check (weight >= 0 and weight <= 1),
  last_fired  timestamptz not null,
  fired       integer not null default 1 check (fired >= 1),
  primary key (tenant, a, b),
  constraint link_ordered check (a < b)
);

create index link_b_idx on link (tenant, b);

-- migrate:down
drop table link;
