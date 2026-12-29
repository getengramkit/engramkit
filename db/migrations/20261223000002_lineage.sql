-- migrate:up

-- Which memory history each OpenBrain memory version belongs to, named by the history's first version (its root).
-- Links are kept between roots, so superseding a memory keeps what was learned about it.
-- Version ids never change history, so a row is never updated.
create table lineage (
  tenant      text not null,
  memory_id   text not null,
  root        text not null,
  primary key (tenant, memory_id)
);

-- migrate:down
drop table lineage;
