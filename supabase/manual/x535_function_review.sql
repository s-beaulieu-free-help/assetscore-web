-- X5.35: read-only review of the five SECURITY DEFINER functions 20261222193000
-- reports as unreviewed, and of the functions the dependency review left at REVIEW.
--
-- For each function:
--   definition   owner, language, SECURITY DEFINER, volatility, configuration, ACL,
--                normalized body md5 and the repository md5 where one exists, and
--                the complete pg_get_functiondef text
--   executable   every non-superuser role, and PUBLIC, that can execute it
--   trigger      each trigger that calls it, with its table and events
--   call         each name followed by "(" that is not schema-qualified, with
--                where that name exists: pg_catalog only, or also elsewhere
--   relation     each name after FROM, JOIN, INTO, UPDATE or TABLE that is not
--                schema-qualified
--   dynamic SQL  EXECUTE of a string, or format() building SQL
--   search path  each schema on its own search_path, and which roles can CREATE there
-- The call and relation rows come from a text scan. They locate names for a reader;
-- the full definition is the evidence.
--
-- One SELECT statement. It reads only the system catalogs and writes nothing.
-- Run it in the SQL editor as postgres.
--
-- status
--   ok         nothing to act on
--   REVIEW     a person must read the definition at this point
--   SHADOWED   an unqualified name also exists outside pg_catalog
--   MISSING    the function is absent
--   INFO       context

with
  targets(signature, finding, repository_md5) as (
    values
      ('public.complete_portfolio(uuid)', 'unreviewed SECURITY DEFINER', null),
      ('public.handle_new_user()', 'unreviewed SECURITY DEFINER', null),
      ('public.portfolio_history_job_holdings()', 'unreviewed SECURITY DEFINER', 'bc6be72c1e4c35dd22c37e0cc91077bd'),
      ('public.portfolio_history_job_portfolios()', 'unreviewed SECURITY DEFINER', '08f38e27e4814418ab6c0a3c8227947a'),
      ('public.publish_portfolio_history_snapshot(jsonb,jsonb)', 'unreviewed SECURITY DEFINER', 'a24fc1ba64c4d63b0192190ee95a7339'),
      ('auth.uid()', 'dependency REVIEW', null),
      ('public.review_rejection_reason(text)', 'dependency ok', '0c3d293a6f3e2a30ad8f64cbdbb49608'),
      ('public.normalize_ticker()', 'dependency REVIEW', null),
      ('public.update_updated_at()', 'dependency REVIEW', null),
      ('public.reset_review_moderation()', 'dependency REVIEW', null)
  ),
  functions as (
    select t.signature, t.finding, t.repository_md5, p.oid, p.prosrc, p.prosecdef, p.proconfig, l.lanname,
      pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\s+', ' ', 'g')) as body_md5,
      -- Comments and string literals removed, so names inside them are not reported.
      pg_catalog.regexp_replace(pg_catalog.regexp_replace(pg_catalog.regexp_replace(
        coalesce(p.prosrc, ''), '--[^\n]*', ' ', 'g'), '''([^'']|'''')*''', ' ', 'g'), '/\*.*?\*/', ' ', 'g') as code
    from targets as t
    left join pg_catalog.pg_proc as p on p.oid = pg_catalog.to_regprocedure(t.signature)
    left join pg_catalog.pg_language as l on l.oid = p.prolang
  ),
  ordinary as (
    select rolname::text as name, oid from pg_catalog.pg_roles where not rolsuper and oid >= 16384
    union all select 'PUBLIC', 0::oid
  ),
  keywords(word) as (
    select pg_catalog.unnest(array[
      'select', 'from', 'where', 'and', 'or', 'not', 'in', 'exists', 'values', 'returning', 'as',
      'coalesce', 'nullif', 'greatest', 'least', 'cast', 'case', 'when', 'then', 'else', 'end',
      'if', 'elsif', 'loop', 'return', 'raise', 'perform', 'into', 'over', 'filter', 'any', 'all',
      'array', 'row', 'on', 'using', 'join', 'set', 'update', 'insert', 'delete', 'conflict', 'do',
      'trim', 'substring', 'position', 'overlay', 'extract', 'interval', 'numeric', 'varchar', 'char',
      'timestamp', 'time', 'decimal', 'is', 'distinct', 'between', 'like', 'ilike', 'similar', 'with',
      'by', 'order', 'group', 'having', 'limit', 'for', 'while', 'foreach', 'declare', 'begin', 'execute'])
  ),
  calls as (
    select distinct f.signature, pg_catalog.lower(m[1]) as name
    from functions as f
    cross join lateral pg_catalog.regexp_matches(f.code, '(?<![.\w"])([A-Za-z_][A-Za-z0-9_]*)\s*\(', 'g') as m
    where pg_catalog.lower(m[1]) not in (select word from keywords)
  ),
  relations as (
    select distinct f.signature, pg_catalog.lower(m[2]) as name
    from functions as f
    cross join lateral pg_catalog.regexp_matches(f.code, '\m(from|join|into|update|table)\s+([A-Za-z_][A-Za-z0-9_]*)\M(?!\s*[.(])', 'gi') as m
    where pg_catalog.lower(m[2]) not in (select word from keywords)
      and pg_catalog.lower(m[2]) not in ('new', 'old', 'only', 'lateral', 'strict')
  ),
  paths as (
    select f.signature, path.entry
    from functions as f
    cross join lateral pg_catalog.unnest(f.proconfig) as setting(value)
    cross join lateral pg_catalog.regexp_split_to_table(pg_catalog.substr(setting.value, 13), '\s*,\s*') as raw(entry)
    cross join lateral (select pg_catalog.btrim(raw.entry, '"') as entry) as path
    where setting.value like 'search_path=%' and path.entry <> ''
  ),
  -- The function's owner is excluded: it can already replace the function itself.
  creators(signature, entry, name) as (
    select distinct p.signature, p.entry, o.name
    from paths as p
    join functions as f on f.signature = p.signature
    join pg_catalog.pg_proc as pr on pr.oid = f.oid
    join pg_catalog.pg_namespace as n on n.oid = pg_catalog.to_regnamespace(p.entry)
    cross join ordinary as o
    where o.oid <> pr.proowner
      and case when o.oid = 0 then exists (
                 select 1 from pg_catalog.aclexplode(coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) as a
                 where a.grantee = 0 and a.privilege_type = 'CREATE')
               else pg_catalog.has_schema_privilege(o.oid, n.oid, 'CREATE') end
  ),
  findings(subject, check_name, status, detail, definition) as (
    select f.signature, 'definition',
      case when f.oid is null then 'MISSING' else 'INFO' end,
      case when f.oid is null then 'absent' else pg_catalog.format(
        '%s; owner %s; language %s; %s; %s; search_path %s; other settings %s; acl %s; body md5 %s%s',
        f.finding, pg_catalog.pg_get_userbyid(p.proowner), f.lanname,
        case when f.prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end,
        case p.provolatile when 'i' then 'IMMUTABLE' when 's' then 'STABLE' else 'VOLATILE' end,
        coalesce((select pg_catalog.substr(c.v, 13) from pg_catalog.unnest(f.proconfig) as c(v) where c.v like 'search_path=%'), 'not set'),
        coalesce((select pg_catalog.string_agg(c.v, '; ') from pg_catalog.unnest(f.proconfig) as c(v) where c.v not like 'search_path=%'), 'none'),
        coalesce(p.proacl::text, 'default (PUBLIC may execute)'), f.body_md5,
        case when f.repository_md5 is null then '; no repository definition'
             when f.repository_md5 = f.body_md5 then ' (repository)'
             else '; repository ' || f.repository_md5 end) end,
      case when f.oid is not null then pg_catalog.pg_get_functiondef(f.oid) end
    from functions as f
    left join pg_catalog.pg_proc as p on p.oid = f.oid
    union all
    select f.signature, 'executable', 'INFO',
      coalesce((select pg_catalog.string_agg(o.name, ', ' order by o.name) from ordinary as o
                where case when o.oid = 0 then exists (
                        select 1 from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) as a
                        where a.grantee = 0 and a.privilege_type = 'EXECUTE')
                      else pg_catalog.has_function_privilege(o.oid, f.oid, 'EXECUTE') end), 'no ordinary role'),
      null
    from functions as f join pg_catalog.pg_proc as p on p.oid = f.oid
    union all
    select f.signature, 'trigger', 'INFO',
      pg_catalog.format('%s on %s: %s %s%s; %s', t.tgname, t.tgrelid::regclass,
        case when t.tgtype & 2 = 2 then 'BEFORE' when t.tgtype & 64 = 64 then 'INSTEAD OF' else 'AFTER' end,
        pg_catalog.concat_ws(' or ',
          case when t.tgtype & 4 = 4 then 'INSERT' end,
          case when t.tgtype & 8 = 8 then 'DELETE' end,
          case when t.tgtype & 16 = 16 then 'UPDATE' end,
          case when t.tgtype & 32 = 32 then 'TRUNCATE' end),
        case when t.tgtype & 1 = 1 then ' FOR EACH ROW' else ' FOR EACH STATEMENT' end,
        case t.tgenabled when 'D' then 'disabled' else 'enabled' end),
      null
    from functions as f join pg_catalog.pg_trigger as t on t.tgfoid = f.oid and not t.tgisinternal
    union all
    select c.signature, 'call',
      case
        when exists (select 1 from pg_catalog.pg_proc as p
                     where p.proname = c.name and p.pronamespace <> 'pg_catalog'::regnamespace
                       and p.pronamespace not in (select oid from pg_catalog.pg_namespace where nspname like 'pg\_toast%' or nspname = 'information_schema'))
          then case when exists (select 1 from pg_catalog.pg_proc as p where p.proname = c.name and p.pronamespace = 'pg_catalog'::regnamespace)
                    then 'SHADOWED' else 'REVIEW' end
        when exists (select 1 from pg_catalog.pg_proc as p where p.proname = c.name and p.pronamespace = 'pg_catalog'::regnamespace) then 'ok'
        else 'REVIEW' end,
      c.name || ': ' || coalesce((
        select pg_catalog.string_agg(distinct n.nspname, ', ' order by n.nspname)
        from pg_catalog.pg_proc as p join pg_catalog.pg_namespace as n on n.oid = p.pronamespace
        where p.proname = c.name), 'not a function in any schema (a type cast or PL/pgSQL construct)'),
      null
    from calls as c
    union all
    select r.signature, 'relation', 'REVIEW',
      r.name || ' is not schema-qualified; it resolves through the search_path of ' || r.signature || ' or its caller',
      null
    from relations as r
    union all
    select f.signature, 'dynamic SQL',
      case when f.code ~* '\mexecute\M' or f.code ~* '\mformat\s*\(' then 'REVIEW' else 'ok' end,
      case when f.code ~* '\mexecute\M' then 'EXECUTE found in the body'
           when f.code ~* '\mformat\s*\(' then 'format() found in the body'
           else 'no EXECUTE or format() in the body' end,
      null
    from functions as f where f.oid is not null
    union all
    select p.signature, 'search path',
      case when exists (select 1 from creators as c where c.signature = p.signature and c.entry = p.entry)
             or (pg_catalog.to_regnamespace(p.entry) is null and p.entry not in ('$user', 'pg_temp'))
           then 'REVIEW' else 'ok' end,
      p.entry || ': ' || case
        when p.entry = 'pg_temp' then 'session temporary schema'
        when p.entry = '$user' then 'schema named after the session user'
        when pg_catalog.to_regnamespace(p.entry) is null then 'schema does not exist'
        else coalesce((select 'CREATE held by ' || pg_catalog.string_agg(c.name, ', ' order by c.name)
                       from creators as c where c.signature = p.signature and c.entry = p.entry),
                      'no ordinary role other than the owner can CREATE') end,
      null
    from paths as p
  )
select subject, check_name, status, detail, definition
from (
  select 0 as part, * from findings
  union all
  select 1, 'summary', 'REVIEW, SHADOWED or MISSING findings', '', pg_catalog.count(*)::text, null
  from findings where status in ('REVIEW', 'SHADOWED', 'MISSING')
) as report
order by part, subject, check_name, detail;
