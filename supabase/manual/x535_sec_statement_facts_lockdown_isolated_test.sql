-- X5.35 sec_statement_facts write lockdown: test for a disposable PostgreSQL cluster.
--
-- Covers what the PGlite suite cannot: a real server, PostgreSQL 15 (CREATEROLE)
-- and 16+ behavior, and atomicity under psql autocommit.
-- It creates cluster-wide roles. Never run it against Supabase or any shared server.
-- It refuses to run unless the database is named x535_lockdown_test and the cluster
-- has none of the Supabase roles.
--
-- Usage, from the repository root, against a throwaway container:
--   docker run --rm -d --name x535pg -e POSTGRES_PASSWORD=local -p 55432:5432 postgres:15
--   createdb -h localhost -p 55432 -U postgres x535_lockdown_test
--   psql -h localhost -p 55432 -U postgres -d x535_lockdown_test -X -v ON_ERROR_STOP=1 \
--     -f supabase/manual/x535_sec_statement_facts_lockdown_isolated_test.sql
-- Repeat with postgres:16 and postgres:17. Success prints "X5.35 isolated lockdown test: PASS".

\set ON_ERROR_STOP on
\set QUIET on

select current_database() = 'x535_lockdown_test'
   and not exists (select 1 from pg_roles where rolname in ('supabase_admin', 'authenticator', 'service_role', 'sec_ticker_ingest'))
   and (select rolsuper from pg_roles where rolname = current_user) as safe_target \gset
\if :safe_target
\else
  \echo 'Refusing to run: use a disposable cluster with database x535_lockdown_test and no Supabase roles.'
  \quit
\endif

select current_setting('server_version_num')::integer < 160000 as pg15,
       current_setting('server_version_num')::integer >= 170000 as pg17,
       version() as server_version \gset
\echo 'server:' :server_version

-- Supabase-shaped roles, with a non-superuser owner.
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit;
grant anon, authenticated, service_role to authenticator;
create role app_owner login createrole;
grant usage, create on schema public to app_owner with grant option;
grant connect, temporary on database x535_lockdown_test to app_owner with grant option;
grant usage, create on schema public to anon, authenticated, service_role;
alter default privileges for role app_owner in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role app_owner in schema public grant all on functions to anon, authenticated, service_role;

-- The identity migration grants CONNECT on database postgres.
grant connect on database postgres to app_owner with grant option;

set role app_owner;
\ir ../migrations/20261202210000_validated_market_data.sql
\ir ../migrations/20261202220000_ingestion_guards.sql
\ir ../migrations/20261218120000_keep_newer_sec_fact_equal_filed.sql
\ir ../migrations/20261219010000_sec_ticker_ingest_identity.sql
\ir ../migrations/20261222190000_x535_metric_write_authz.sql
insert into public.sec_ticker_ingest_authz values
  ('MRNA', '0001682852', '2026-12-01', '2024-12-31', '2026-09-30', 'raw-manifest', true);
insert into public.sec_ticker_ingest_keys values ('MRNA', 'Revenues', '2025-12-31', 'annual_fact');
reset role;

-- Hostile ACL state: column grants, PUBLIC, a grant chain, a group reached by
-- inheritance and by SET ROLE, EXECUTE grants and authorization-table access.
create role etl_writer nologin;
create role etl_helper nologin;
create role writer_group nologin;
create role member_inherit login inherit;
create role member_set login noinherit;
create role rogue login;
grant writer_group to member_inherit, member_set;
grant usage on schema public to etl_writer, etl_helper, writer_group, rogue;

set role app_owner;
revoke insert on public.sec_statement_facts from service_role;
grant insert (ticker, concept, period_end, value, method, retrieved_at, validation_status) on public.sec_statement_facts to service_role;
grant update (value) on public.sec_statement_facts to public;
grant all on public.sec_statement_facts to etl_writer with grant option;
grant insert, update, delete on public.sec_statement_facts to writer_group;
grant execute on function public.upsert_sec_ticker_metrics(text, jsonb) to rogue;
grant execute on function public.sec_ticker_ingest_approved_ticker() to public;
grant select, insert on public.sec_ticker_metric_keys to service_role;
grant update (enabled) on public.sec_ticker_metric_authz to authenticated;
reset role;
set role etl_writer;
grant insert, delete on public.sec_statement_facts to etl_helper;
reset role;

create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if not ok then raise exception 'FAIL: %', label; end if;
end $$;

select pg_temp.expect(has_any_column_privilege('service_role', 'public.sec_statement_facts', 'INSERT'), 'hostile column grant present');
\if :pg17
  select pg_temp.expect(has_table_privilege('etl_writer', 'public.sec_statement_facts', 'MAINTAIN'), 'GRANT ALL includes MAINTAIN on PostgreSQL 17');
  \echo 'ok: MAINTAIN present before lockdown'
\endif

-- Fingerprint of every privilege the lockdown would revoke, to prove an abort leaves it intact.
create function pg_temp.acl_fingerprint() returns text language sql as $$
  select md5(coalesce(string_agg(e, ';' order by e), ''))
  from (
    select format('%s|%s|%s|%s|%s', c.oid::regclass, x.grantor, x.grantee, x.privilege_type, x.is_grantable) as e
    from pg_class c, aclexplode(c.relacl) x
    where c.relname in ('sec_statement_facts', 'sec_ticker_ingest_authz', 'sec_ticker_ingest_keys', 'sec_ticker_metric_authz', 'sec_ticker_metric_keys')
      and c.relnamespace = 'public'::regnamespace
    union all
    select format('%s.%s|%s|%s|%s|%s', a.attrelid::regclass, a.attname, x.grantor, x.grantee, x.privilege_type, x.is_grantable)
    from pg_attribute a, aclexplode(a.attacl) x
    where a.attrelid = 'public.sec_statement_facts'::regclass or a.attrelid = 'public.sec_ticker_metric_authz'::regclass
    union all
    select format('%s|%s|%s|%s|%s', p.oid::regprocedure, x.grantor, x.grantee, x.privilege_type, x.is_grantable)
    from pg_proc p, aclexplode(p.proacl) x
    where p.proname in ('upsert_sec_ticker_facts', 'upsert_sec_ticker_metrics', 'sec_ticker_ingest_approved_ticker')
  ) as entries(e)
$$;
select pg_temp.acl_fingerprint() as hostile_acl \gset

-- 1. PostgreSQL 15 and earlier: an ordinary CREATEROLE role aborts the lockdown.
\if :pg15
  create role auth_admin login createrole;
  set role app_owner;
  \set ON_ERROR_STOP off
  \ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
  \set failed :ERROR
  \set ON_ERROR_STOP on
  reset role;
  select :failed and :'LAST_ERROR_MESSAGE' like '%auth_admin has CREATEROLE%' as aborted \gset
  select pg_temp.expect(:'aborted'::boolean, 'CREATEROLE abort on PostgreSQL 15');
  select pg_temp.expect(pg_temp.acl_fingerprint() = :'hostile_acl', 'nothing revoked after CREATEROLE abort');
  \echo 'ok: PostgreSQL 15 CREATEROLE precondition aborted, ACLs unchanged'
  drop role auth_admin;
\else
  create role auth_admin login createrole;
  select pg_temp.expect(not pg_has_role('auth_admin', 'app_owner', 'MEMBER') and not pg_has_role('auth_admin', 'sec_ticker_ingest', 'MEMBER'),
                        'CREATEROLE role has no membership path on PostgreSQL 16+');
  \echo 'ok: PostgreSQL 16+ CREATEROLE role left to the membership check'
\endif

-- 2. Membership in pg_write_all_data aborts atomically under psql autocommit.
create role bulk_loader nologin;
grant pg_write_all_data to bulk_loader;
set role app_owner;
\set ON_ERROR_STOP off
\ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
\set failed :ERROR
\set ON_ERROR_STOP on
reset role;
select :failed and :'LAST_ERROR_MESSAGE' like '%bulk_loader is a member of pg_write_all_data%' as aborted \gset
select pg_temp.expect(:'aborted'::boolean, 'pg_write_all_data abort');
select pg_temp.expect(pg_temp.acl_fingerprint() = :'hostile_acl', 'nothing revoked after membership abort');
\echo 'ok: phase 1 abort (pg_write_all_data member), ACLs unchanged'
drop role bulk_loader;

-- 2b. A phase 3 failure happens after the REVOKEs ran. They must roll back too.
set role app_owner;
create view public.x535_facts_view as select * from public.sec_statement_facts;
revoke all on public.x535_facts_view from anon, authenticated;
grant insert on public.x535_facts_view to service_role;
\set ON_ERROR_STOP off
\ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
\set failed :ERROR
\set ON_ERROR_STOP on
drop view public.x535_facts_view;
reset role;
select :failed and :'LAST_ERROR_MESSAGE' like '%service_role can write public.x535_facts_view%' as aborted \gset
select pg_temp.expect(:'aborted'::boolean, 'phase 3 abort on writable view');
select pg_temp.expect(pg_temp.acl_fingerprint() = :'hostile_acl', 'phase 2 revocations rolled back after phase 3 abort');
\echo 'ok: phase 3 abort (writable view) rolled back every phase 2 REVOKE under autocommit'

-- 3. The lockdown succeeds, as the non-superuser owner, under autocommit.
set role app_owner;
\ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
reset role;
\echo 'ok: lockdown applied by the non-superuser owner'
\if :pg17
  select pg_temp.expect(not has_table_privilege('etl_writer', 'public.sec_statement_facts', 'MAINTAIN')
                        and not exists (select 1 from pg_class c, aclexplode(c.relacl) x
                                        where c.oid = 'public.sec_statement_facts'::regclass and x.privilege_type = 'MAINTAIN'
                                          and x.grantee <> c.relowner),
                        'MAINTAIN revoked on PostgreSQL 17');
  \echo 'ok: MAINTAIN revoked'
\endif

-- 4. Every ordinary role and PUBLIC: no write, no authorization-table access, no
--    restricted EXECUTE (except sec_ticker_ingest), no non-owner ACL entry.
select pg_temp.expect(not exists (
  select 1
  from (select rolname::text as s from pg_roles where not rolsuper and rolname <> 'app_owner' and oid >= 16384
        union all select 'public') as subjects
  where has_table_privilege(s, 'public.sec_statement_facts', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     or has_any_column_privilege(s, 'public.sec_statement_facts', 'INSERT, UPDATE, REFERENCES')
     or has_table_privilege(s, 'public.sec_ticker_metric_keys', 'SELECT, INSERT, UPDATE, DELETE')
     or has_any_column_privilege(s, 'public.sec_ticker_metric_authz', 'SELECT, UPDATE')
     or (s <> 'sec_ticker_ingest' and has_function_privilege(s, 'public.upsert_sec_ticker_metrics(text, jsonb)', 'EXECUTE'))
     or (s <> 'sec_ticker_ingest' and has_function_privilege(s, 'public.sec_ticker_ingest_approved_ticker()', 'EXECUTE'))
), 'no ordinary role keeps a write path');
select pg_temp.expect(not exists (
  select 1 from pg_attribute a, aclexplode(a.attacl) x
  where a.attrelid = 'public.sec_statement_facts'::regclass and x.privilege_type <> 'SELECT'
), 'no column write ACL remains');
select pg_temp.expect(has_table_privilege('etl_writer', 'public.sec_statement_facts', 'SELECT')
                      and not has_table_privilege('etl_helper', 'public.sec_statement_facts', 'SELECT'),
                      'grant chain removed, direct SELECT kept');

-- 5. Behavior: SET ROLE through the group is denied; the ingest writer works.
set role member_set;
set role writer_group;
\set ON_ERROR_STOP off
delete from public.sec_statement_facts;
\set failed :ERROR
\set ON_ERROR_STOP on
reset role;
select :failed and :'LAST_ERROR_MESSAGE' like '%permission denied%' as denied \gset
select pg_temp.expect(:'denied'::boolean, 'SET ROLE writer_group denied');

set role sec_ticker_ingest;
select count(*) as written from public.upsert_sec_ticker_facts('raw-manifest',
  '[{"ticker":"MRNA","concept":"Revenues","period_end":"2025-12-31","method":"annual_fact","value":1,"unit":"USD","form":"10-K","accession":"a","filed":"2026-02-20"}]'::jsonb) \gset
reset role;
select pg_temp.expect(:written = 1, 'restricted writer still works');

\echo 'ok: privilege checks, SET ROLE denial and restricted writer'

-- 6. Idempotent, as the owner and as a superuser.
select pg_temp.acl_fingerprint() as locked_acl \gset
set role app_owner;
\ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
reset role;
\ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
select pg_temp.expect(pg_temp.acl_fingerprint() = :'locked_acl', 'reapplication changes nothing');
\echo 'ok: reapplied as owner and superuser with identical ACLs'

-- 7. Fail closed when a restricted writer is missing.
alter function public.upsert_sec_ticker_metrics(text, jsonb) rename to x535_renamed_writer;
set role app_owner;
\set ON_ERROR_STOP off
\ir ../migrations/20261222193000_x535_sec_statement_facts_write_lockdown.sql
\set failed :ERROR
\set ON_ERROR_STOP on
reset role;
alter function public.x535_renamed_writer(text, jsonb) rename to upsert_sec_ticker_metrics;
select :failed and :'LAST_ERROR_MESSAGE' like '%restricted SEC functions must exist%' as aborted \gset
select pg_temp.expect(:'aborted'::boolean, 'missing writer aborts');
\echo 'ok: missing restricted function fails closed'

\echo 'X5.35 isolated lockdown test: PASS'
