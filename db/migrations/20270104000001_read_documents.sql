-- migrate:up

-- The documents a read returned, by their ids in OpenBrain, beside the memories it returned. A recall's sections are
-- recorded as the documents they are in. As with memories, what was searched for is never kept.
alter table read_access add column documents text[] not null default '{}';

-- migrate:down
alter table read_access drop column documents;
