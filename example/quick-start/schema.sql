pragma journal_mode = wal;

create table if not exists roles (
  id text primary key,
  name text not null,
  active integer not null,
  version integer not null
);

create table if not exists logs (
  id text primary key,
  action text not null
);
