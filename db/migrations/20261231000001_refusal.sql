-- migrate:up

-- The requests OpenBrain refused, by the hour, for the control plane's security alerts: which brain, which account
-- (the signed-in account or the app whose key acted; '' when the token itself was refused, so no account is known),
-- and what kind of refusal (token-refused, forbidden, not-found). Never what was asked for. The account page's own
-- tokens (dashboard- clients) aren't counted here: the control plane counts what they are refused itself.
create table refusal (
  hour     timestamptz not null,
  brain    text not null,
  account  text not null,
  kind     text not null,
  count    bigint not null default 0,
  primary key (brain, hour, account, kind)
);

-- migrate:down
drop table refusal;
