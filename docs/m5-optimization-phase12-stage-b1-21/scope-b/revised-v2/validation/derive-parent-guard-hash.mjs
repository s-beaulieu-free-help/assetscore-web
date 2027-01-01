// Derive portfolio_parent_guard body MD5 on a throwaway local PostgreSQL 17 cluster.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCluster, bindSql, LOCAL_REF } from '../../validation/local-cluster.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const revised = path.resolve(here, '..');
const frozen = path.resolve(revised, '..');
const bin = process.argv[2] ?? 'C:\\Users\\Admin\\x535-pg\\pg17\\package\\native\\bin';
const port = Number(process.argv[3] ?? 55442);

const cl = await startCluster(bin, port);
try {
  const bind = bindSql(fs.readFileSync(path.join(frozen, 'candidate/sql/00_bind_rehearsal_identity.sql'), 'utf8'), LOCAL_REF);
  await cl.c.query(bind);
  await cl.c.query(fs.readFileSync(path.join(frozen, 'candidate/sql/01_schema_fixture.sql'), 'utf8'));
  let candidate = fs.readFileSync(path.join(revised, 'sql/scope_b_deletion_only_v2.sql'), 'utf8');
  candidate = candidate.replace(/do \$pins\$[\s\S]*?\$pins\$;/, '-- pins skipped for hash derivation');
  await cl.c.query(candidate);
  const row = (await cl.c.query(`
    select pg_catalog.md5(pg_catalog.regexp_replace(pg_catalog.btrim(p.prosrc), '\\s+', ' ', 'g')) as body,
           pg_catalog.pg_get_triggerdef(t.oid) as delete_def,
           (select pg_catalog.pg_get_triggerdef(t2.oid) from pg_catalog.pg_trigger t2
             where t2.tgrelid = 'public.portfolios'::regclass and t2.tgname = 'zz_portfolios_parent_truncate') as truncate_def,
           t.tgenabled
    from pg_catalog.pg_proc p
    join pg_catalog.pg_trigger t on t.tgfoid = p.oid
    where p.oid = 'portfolio_guard.portfolio_parent_guard()'::regprocedure
      and t.tgname = 'zz_portfolios_parent_delete'
  `)).rows[0];
  console.log(JSON.stringify(row, null, 2));
} finally {
  await cl.stop();
}
