-- migrate:up

-- What the linked brain's owner chose for a link: the most searches it makes in a UTC day (null: engramkit's own
-- LINK_DAILY_SEARCHES), and the shared spaces of that brain it covers (null: every one the person can read). The
-- person's own memories there are always covered, and a space they can no longer read is never searched.
alter table brain_link add column daily_cap integer check (daily_cap between 1 and 100000);
alter table brain_link add column spaces text[] check (spaces is null or cardinality(spaces) <= 100);

-- migrate:down
alter table brain_link drop column spaces;
alter table brain_link drop column daily_cap;
