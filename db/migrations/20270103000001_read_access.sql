-- migrate:up

-- Who read which memories of each OpenBrain, and when: one row per read through engramkit, whether it came back with
-- memories or not. brain is the OpenBrain as engramkit files it (as usage does). actor is how the reader signed in:
-- 'agent-token' (a person's own or an app's token), 'member-session' (the account page's dashboard-… tokens) or
-- 'linked-brain' (a person's search from another brain they linked, link naming the link). account is the signed-in
-- account, or the app whose key acted for an end user; end_user is the app's own id for that end user, '' when none.
-- action is what was read; memories are the ids that came back. What was searched for is never kept.
create table read_access (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  brain     text not null check (length(brain) between 1 and 300),
  actor     text not null check (actor in ('agent-token', 'member-session', 'linked-brain')),
  account   text not null check (length(account) between 1 and 300),
  end_user  text not null default '' check (length(end_user) <= 300),
  link      uuid check ((link is null) = (actor <> 'linked-brain')),
  action    text not null check (action in ('recall', 'search', 'list', 'get', 'history', 'map', 'export')),
  memories  text[] not null default '{}'
);

create index read_access_brain_id on read_access (brain, id desc);
create index read_access_link on read_access (link) where link is not null;

-- The log is append-only: no row is changed, and rows are deleted only by forget_read_access, which deletes a
-- deleted brain's rows, an erased end user's, or those of a deleted brain's links, as engramkit's other records of
-- them are.
create function read_access_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and current_setting('engramkit.forget_read_access', true) = 'on' then
    return old;
  end if;
  raise exception 'read_access is append-only';
end $$;

create trigger read_access_append_only before update or delete on read_access
  for each row execute function read_access_append_only();
create trigger read_access_no_truncate before truncate on read_access
  for each statement execute function read_access_append_only();

-- Deletes the rows of one brain (p_brain), narrowed to one account's end user when p_account and p_end_user are
-- given, or the rows of the links in p_links. Answers how many it deleted.
create function forget_read_access(p_brain text, p_account text default null, p_end_user text default null, p_links uuid[] default null)
returns bigint language plpgsql as $$
declare
  gone bigint;
begin
  if p_brain is null and p_links is null then
    raise exception 'forget_read_access needs a brain or links';
  end if;
  if (p_account is null) <> (p_end_user is null) then
    raise exception 'forget_read_access takes an account and an end user together';
  end if;
  perform set_config('engramkit.forget_read_access', 'on', true);
  delete from read_access
  where (p_brain is null or brain = p_brain)
    and (p_account is null or (account = p_account and end_user = p_end_user))
    and (p_links is null or link = any(p_links));
  get diagnostics gone = row_count;
  perform set_config('engramkit.forget_read_access', 'off', true);
  return gone;
end $$;

-- migrate:down
drop function forget_read_access(text, text, text, uuid[]);
drop table read_access;
drop function read_access_append_only();
