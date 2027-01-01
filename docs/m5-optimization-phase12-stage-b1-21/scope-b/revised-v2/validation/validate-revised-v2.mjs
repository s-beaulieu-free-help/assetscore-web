// Local PostgreSQL 17 validation for Scope B revised-v2.
// Throwaway loopback cluster and synthetic data only. Does not touch production.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCluster, bindSql, LOCAL_REF } from '../../validation/local-cluster.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const revised = path.resolve(here, '..');
const frozen = path.resolve(revised, '..');
const evidenceDir = path.join(revised, 'evidence');
const bin = process.argv[2] ?? 'C:\\Users\\Admin\\x535-pg\\pg17\\package\\native\\bin';
const port = Number(process.argv[3] ?? 55443);

const USER = '11111111-1111-4111-8111-111111111111';
const P_RESOLVED = '22222222-2222-4222-8222-222222222221';
const P_UNRESOLVED = '22222222-2222-4222-8222-222222222222';
const P_RPC = '22222222-2222-4222-8222-222222222223';
const P_ACCOUNT = '22222222-2222-4222-8222-222222222224';
const P_CONCUR = '22222222-2222-4222-8222-222222222225';
const H_RESOLVED = '33333333-3333-4333-8333-333333333331';
const H_UNRESOLVED = '33333333-3333-4333-8333-333333333332';
const H_RPC = '33333333-3333-4333-8333-333333333333';
const H_ACCOUNT = '33333333-3333-4333-8333-333333333334';
const H_CONCUR = '33333333-3333-4333-8333-333333333335';

const checks = [];
const check = (id, name, ok, detail) => {
  checks.push({ id, name, ok: ok === true, detail });
  console.log(`${ok === true ? 'ok  ' : 'FAIL'} ${id} ${name}`);
  if (ok !== true) console.log(JSON.stringify(detail));
  return ok === true;
};

function lastRow(res) {
  const row = [...(Array.isArray(res) ? res : [res])].reverse().find((r) => r.rows?.length);
  return row ? row.rows[0] : null;
}

async function attempt(c, sql, params) {
  try {
    const r = await c.query(sql, params);
    return { ok: true, rowCount: r.rowCount, value: r.rows?.[0] ? Object.values(r.rows[0])[0] : null };
  } catch (e) {
    await c.query('rollback').catch(() => {});
    return { ok: false, sqlstate: e.code, message: e.message };
  }
}

async function asUser(c, sql, params) {
  await c.query('begin');
  try {
    await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
    await c.query('set local role authenticated');
    const r = await c.query(sql, params);
    await c.query('commit');
    return { ok: true, rowCount: r.rowCount, value: r.rows?.[0] ? Object.values(r.rows[0])[0] : null };
  } catch (e) {
    await c.query('rollback').catch(() => {});
    return { ok: false, sqlstate: e.code, message: e.message };
  }
}

const cl = await startCluster(bin, port);
const evidence = {
  kind: 'local-postgresql-17-scope-b-revised-v2-validation',
  note: 'Local evidence only. Not production evidence. Frozen Scope B artifacts were not modified.',
  started_at: new Date().toISOString(),
  checks,
};

try {
  evidence.server_version = (await cl.c.query('select version()')).rows[0].version;
  check('ENV', 'PostgreSQL 17 on loopback', /^PostgreSQL 17\./.test(evidence.server_version), evidence.server_version);

  await cl.c.query(bindSql(fs.readFileSync(path.join(frozen, 'candidate/sql/00_bind_rehearsal_identity.sql'), 'utf8'), LOCAL_REF));
  await cl.c.query(fs.readFileSync(path.join(frozen, 'candidate/sql/01_schema_fixture.sql'), 'utf8'));

  await cl.su.query(`insert into auth.users (id, email, email_confirmed_at) values ($1, 'b1-revised-v2@example.invalid', now())`, [USER]);
  await cl.su.query(`insert into b1_rehearsal.synthetic_users (user_id, label) values ($1, 'revised-v2')`, [USER]);
  await cl.c.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await cl.c.query(`insert into public.portfolios (id, user_id, name) values
    ($1, $6, 'resolved'), ($2, $6, 'unresolved'), ($3, $6, 'rpc'), ($4, $6, 'account'), ($5, $6, 'concur')`,
    [P_RESOLVED, P_UNRESOLVED, P_RPC, P_ACCOUNT, P_CONCUR, USER]);
  await cl.c.query(`insert into public.portfolio_stocks (id, portfolio_id, ticker, allocation, amount, shares) values
    ($1, $6, 'AAA', 100, 100, null),
    ($2, $7, 'BBB', 100, 100, 1.5),
    ($3, $8, 'CCC', 100, 100, null),
    ($4, $9, 'DDD', 100, 100, null),
    ($5, $10, 'EEE', 100, 100, null)`,
    [H_RESOLVED, H_UNRESOLVED, H_RPC, H_ACCOUNT, H_CONCUR, P_RESOLVED, P_UNRESOLVED, P_RPC, P_ACCOUNT, P_CONCUR]);
  await cl.c.query(`select set_config('request.jwt.claims', '', false)`);

  await cl.c.query(fs.readFileSync(path.join(revised, 'sql/scope_b_deletion_only_v2.sql'), 'utf8'));
  const verify = (await cl.c.query(fs.readFileSync(path.join(revised, 'sql/scope_b_verify_v2.sql'), 'utf8'))).rows[0].scope_b_verify;
  evidence.verify = verify;
  check('VERIFY', 'revised candidate verifier passes after install', verify.passed === true, verify.mismatches);

  const unresolved = (await cl.c.query(
    `select portfolio_guard.legacy_unresolved(s) as unresolved from public.portfolio_stocks s where id = $1`,
    [H_UNRESOLVED],
  )).rows[0].unresolved;
  check('SEED', 'pre-install share-only holding is unresolved after freeze columns exist', unresolved === true, unresolved);

  const originTable = await asUser(cl.c, `delete from public.portfolios where id = $1 returning id`, [P_RESOLVED]);
  const resolvedGone = (await cl.c.query(`select count(*)::int as n from public.portfolios where id = $1`, [P_RESOLVED])).rows[0].n;
  const resolvedHoldings = (await cl.c.query(`select count(*)::int as n from public.portfolio_stocks where portfolio_id = $1`, [P_RESOLVED])).rows[0].n;
  check('ORIGIN-TABLE', 'origin-mode application table delete of a resolved portfolio succeeds and cascades holdings',
    originTable.ok && resolvedGone === 0 && resolvedHoldings === 0, { originTable, resolvedGone, resolvedHoldings });

  const originRpc = await asUser(cl.c, `select public.delete_portfolios($1::uuid[])`, [[P_RPC]]);
  const rpcGone = (await cl.c.query(`select count(*)::int as n from public.portfolios where id = $1`, [P_RPC])).rows[0].n;
  check('ORIGIN-RPC', 'origin-mode delete_portfolios of a resolved portfolio succeeds',
    originRpc.ok && originRpc.value === 1 && rpcGone === 0, { originRpc, rpcGone });

  const unresolvedDelete = await asUser(cl.c, `delete from public.portfolios where id = $1 returning id`, [P_UNRESOLVED]);
  const unresolvedKept = (await cl.c.query(`select count(*)::int as n from public.portfolio_stocks where id = $1`, [H_UNRESOLVED])).rows[0].n;
  check('UNRESOLVED', 'origin-mode portfolio delete is refused while unresolved holdings exist',
    unresolvedDelete.ok === false && unresolvedDelete.sqlstate === 'LSD01' && unresolvedKept === 1, { unresolvedDelete, unresolvedKept });

  const unresolvedRpc = await asUser(cl.c, `select public.delete_portfolios($1::uuid[])`, [[P_UNRESOLVED]]);
  check('UNRESOLVED-RPC', 'origin-mode delete_portfolios is refused while unresolved holdings exist',
    unresolvedRpc.ok === false && unresolvedRpc.sqlstate === 'LSD01', unresolvedRpc);

  await cl.c.query('begin');
  await cl.c.query(`set local session_replication_role = replica`);
  const replicaDelete = await attempt(cl.c, `delete from public.portfolios where id = $1`, [P_ACCOUNT]);
  await cl.c.query('rollback').catch(() => {});
  const accountKept = (await cl.c.query(`select count(*)::int as n from public.portfolios where id = $1`, [P_ACCOUNT])).rows[0].n;
  const accountHoldings = (await cl.c.query(`select count(*)::int as n from public.portfolio_stocks where id = $1`, [H_ACCOUNT])).rows[0].n;
  check('REPLICA-DELETE', 'replica-mode portfolio deletion is rejected and holdings remain',
    replicaDelete.ok === false && replicaDelete.sqlstate === '55000' && /replica mode/.test(replicaDelete.message) && accountKept === 1 && accountHoldings === 1,
    { replicaDelete, accountKept, accountHoldings });

  await cl.c.query('begin');
  await cl.c.query(`set local session_replication_role = replica`);
  await cl.c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await cl.c.query('set local role authenticated');
  const replicaRpc = await attempt(cl.c, `select public.delete_portfolios($1::uuid[])`, [[P_ACCOUNT]]);
  await cl.c.query('rollback').catch(() => {});
  check('REPLICA-RPC', 'K1 rejects delete_portfolios in replica mode',
    replicaRpc.ok === false && replicaRpc.sqlstate === '55000' && /origin or local/.test(replicaRpc.message), replicaRpc);

  const truncate = await attempt(cl.c, `truncate public.portfolios cascade`);
  const truncateKept = (await cl.c.query(`select count(*)::int as n from public.portfolios where id = $1`, [P_UNRESOLVED])).rows[0].n;
  check('TRUNCATE', 'portfolio truncation is rejected',
    truncate.ok === false && truncate.sqlstate === '55000' && truncateKept === 1, { truncate, truncateKept });

  await cl.c.query('begin');
  await cl.c.query(`set local session_replication_role = replica`);
  const replicaTruncate = await attempt(cl.c, `truncate public.portfolios cascade`);
  await cl.c.query('rollback').catch(() => {});
  const replicaTruncateKept = (await cl.c.query(`select count(*)::int as n from public.portfolios where id = $1`, [P_UNRESOLVED])).rows[0].n;
  check('TRUNCATE-REPLICA', 'replica-mode portfolio truncation is rejected',
    replicaTruncate.ok === false && replicaTruncate.sqlstate === '55000' && replicaTruncateKept === 1, { replicaTruncate, replicaTruncateKept });

  const other = await cl.connect('postgres');
  await cl.c.query('begin');
  await cl.c.query(`select 1 from public.portfolio_stocks where id = $1 for update`, [H_UNRESOLVED]);
  await other.query('begin');
  await other.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await other.query('set local role authenticated');
  const deleting = other.query(`delete from public.portfolios where id = $1`, [P_UNRESOLVED]);
  await new Promise((r) => setTimeout(r, 400));
  await cl.c.query('commit');
  const concurrent = await deleting.then((r) => ({ ok: true, rowCount: r.rowCount }), (e) => ({ ok: false, sqlstate: e.code, message: e.message }));
  await other.query('rollback').catch(() => {});
  await other.query('reset role').catch(() => {});
  const unresolvedKeptAfterWait = (await cl.c.query(`select count(*)::int as n from public.portfolios where id = $1`, [P_UNRESOLVED])).rows[0].n;
  check('CONCUR', 'concurrent portfolio deletion waits for the holding lock and then refuses unresolved holdings',
    concurrent.ok === false && concurrent.sqlstate === 'LSD01' && unresolvedKeptAfterWait === 1, { concurrent, unresolvedKeptAfterWait });

  await cl.c.query('begin');
  await cl.c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await cl.c.query('set local role authenticated');
  await cl.c.query(`delete from public.portfolios where id = $1`, [P_ACCOUNT]);
  await other.query('begin');
  await other.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await other.query('set local role authenticated');
  const blockedWrite = other.query(`update public.portfolio_stocks set amount = 101 where id = $1`, [H_ACCOUNT]).then(
    (r) => ({ ok: true, rowCount: r.rowCount }),
    (e) => ({ ok: false, sqlstate: e.code, message: e.message }),
  );
  await new Promise((r) => setTimeout(r, 250));
  await cl.c.query('commit');
  const writeAfterDelete = await blockedWrite;
  await other.query('rollback').catch(() => {});
  await other.query('reset role').catch(() => {});
  const accountHoldingGone = (await cl.c.query(`select count(*)::int as n from public.portfolio_stocks where id = $1`, [H_ACCOUNT])).rows[0].n;
  check('CONCUR-WRITE', 'a holding write that races a successful portfolio delete cannot revive the deleted row',
    accountHoldingGone === 0 && (writeAfterDelete.ok === false || writeAfterDelete.rowCount === 0), { writeAfterDelete, accountHoldingGone });

  const account = await asUser(cl.c, `select public.delete_own_account()`);
  const accountGone = (await cl.c.query(`select count(*)::int as n from auth.users where id = $1`, [USER])).rows[0].n;
  check('ACCOUNT-BLOCKED', 'origin-mode delete_own_account is refused while unresolved holdings remain',
    account.ok === false && account.sqlstate === 'LSD01' && accountGone === 1, { account, accountGone });

  await cl.c.query(`alter table public.portfolio_stocks disable trigger zz_portfolio_stocks_legacy_preserve`);
  await cl.c.query(`alter table public.portfolio_stocks disable trigger zz_portfolio_stocks_legacy_delete`);
  await cl.c.query(`alter table public.portfolio_stocks disable trigger zzz_portfolio_stocks_gate`);
  await cl.c.query(`update public.portfolio_stocks set shares = null where id = $1`, [H_UNRESOLVED]);
  await cl.c.query(`alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_preserve`);
  await cl.c.query(`alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_delete`);
  await cl.c.query(`alter table public.portfolio_stocks enable trigger zzz_portfolio_stocks_gate`);
  await cl.c.query(`delete from public.portfolios where id = $1`, [P_UNRESOLVED]);
  await cl.c.query(`delete from public.portfolios where id = $1`, [P_CONCUR]);

  const accountOk = await asUser(cl.c, `select public.delete_own_account()`);
  const userGone = (await cl.c.query(`select count(*)::int as n from auth.users where id = $1`, [USER])).rows[0].n;
  const portfoliosLeft = (await cl.c.query(`select count(*)::int as n from public.portfolios`)).rows[0].n;
  check('ACCOUNT-OK', 'origin-mode delete_own_account succeeds after holdings are resolved or removed',
    accountOk.ok && userGone === 0 && portfoliosLeft === 0, { accountOk, userGone, portfoliosLeft });

  const restore = lastRow(await cl.c.query(fs.readFileSync(path.join(revised, 'sql/scope_b_restore_verify_v2.sql'), 'utf8'))).scope_b_restore_verify_v2;
  evidence.restore = restore;
  check('RESTORE', 'restore verifier confirms ENABLE ALWAYS parent and holding guards',
    restore.parent_delete_always && restore.parent_truncate_always && restore.holding_delete_always && restore.fk_triggers_ordinary,
    restore);

  await cl.c.query(`alter table public.portfolios enable trigger zz_portfolios_parent_delete`);
  const restoreFail = lastRow(await cl.c.query(fs.readFileSync(path.join(revised, 'sql/scope_b_restore_verify_v2.sql'), 'utf8'))).scope_b_restore_verify_v2;
  check('RESTORE-DRIFT', 'restore verifier fails if ENABLE ALWAYS is lost', restoreFail.parent_delete_always === false, restoreFail);
  await cl.c.query(`alter table public.portfolios enable always trigger zz_portfolios_parent_delete`);

  await cl.su.query(`insert into auth.users (id, email, email_confirmed_at) values ($1, 'b1-revised-v2-replica@example.invalid', now())`, [USER]);
  await cl.su.query(`insert into b1_rehearsal.synthetic_users (user_id, label) values ($1, 'revised-v2-replica') on conflict do nothing`, [USER]);
  await cl.c.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await cl.c.query(`insert into public.portfolios (id, user_id, name) values ($1, $2, 'replica-user')`, [P_ACCOUNT, USER]);
  await cl.c.query(`select set_config('request.jwt.claims', '', false)`);
  await cl.c.query('begin');
  await cl.c.query(`set local session_replication_role = replica`);
  const replicaUser = await attempt(cl.c, `delete from auth.users where id = $1`, [USER]);
  await cl.c.query('commit').catch(() => {});
  const orphanPortfolios = (await cl.c.query(`select count(*)::int as n from public.portfolios where user_id = $1`, [USER])).rows[0].n;
  check('RESIDUAL-AUTH', 'replica-mode auth.users deletion remains unprotected and can orphan portfolios',
    replicaUser.ok === true && orphanPortfolios === 1, { replicaUser, orphanPortfolios });

  await cl.c.query(`set session_replication_role = origin`);
  await cl.c.query(`delete from public.portfolios where user_id = $1`, [USER]);

  const rollbackBlocked = await attempt(cl.c, fs.readFileSync(path.join(revised, 'sql/scope_b_rollback_v2.sql'), 'utf8'));
  check('ROLLBACK-EMPTY', 'rollback succeeds when no unresolved holdings remain', rollbackBlocked.ok === true, rollbackBlocked);
  const schemaGone = (await cl.c.query(`select pg_catalog.to_regnamespace('portfolio_guard') is null as gone`)).rows[0].gone;
  const parentGone = (await cl.c.query(`select not exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.portfolios'::regclass and t.tgname like 'zz_portfolios_parent_%'
  ) as gone`)).rows[0].gone;
  check('ROLLBACK-CLEAN', 'rollback removes portfolio-parent guards and portfolio_guard', schemaGone && parentGone, { schemaGone, parentGone });
} catch (e) {
  check('EXCEPTION', 'validation completed without unexpected error', false, { message: e.message, stack: e.stack });
} finally {
  evidence.finished_at = new Date().toISOString();
  evidence.passed = checks.every((c) => c.ok);
  evidence.failed = checks.filter((c) => !c.ok).map((c) => c.id);
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'local-pg17-revised-v2.json'), JSON.stringify(evidence, null, 2));
  await cl.stop();
  if (!evidence.passed) process.exitCode = 1;
}
