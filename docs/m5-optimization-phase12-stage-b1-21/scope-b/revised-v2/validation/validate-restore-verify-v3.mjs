// Local PostgreSQL 17 restore-verifier v3 validation.
// Throwaway loopback cluster and synthetic data only. Does not touch production.
// Does not overwrite historical revised-v2 evidence.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCluster, bindSql, LOCAL_REF } from '../../validation/local-cluster.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const revised = path.resolve(here, '..');
const frozen = path.resolve(revised, '..');
const evidenceDir = path.join(revised, 'evidence');
const bin = process.argv[2] ?? 'C:\\Users\\Admin\\x535-pg\\pg17\\package\\native\\bin';
const port = Number(process.argv[3] ?? 55455);

const USER = '11111111-1111-4111-8111-111111111111';
const PORTFOLIO = '22222222-2222-4222-8222-222222222221';
const HOLDING = '33333333-3333-4333-8333-333333333331';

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

async function restore(c, file, key) {
  return lastRow(await c.query(fs.readFileSync(path.join(revised, file), 'utf8')))[key];
}

async function expectFail(c, id, name, mutate, undo) {
  await mutate();
  const result = await restore(c, 'sql/scope_b_restore_verify_v3.sql', 'scope_b_restore_verify_v3');
  const ok = result.passed === false;
  check(id, name, ok, { passed: result.passed, checks: result.checks });
  await undo();
  const recovered = await restore(c, 'sql/scope_b_restore_verify_v3.sql', 'scope_b_restore_verify_v3');
  check(`${id}-RECOVER`, `${name} recovery restores passed=true`, recovered.passed === true, recovered.checks);
}

const TRIGGERS = [
  {
    id: 'HOLD-DELETE',
    table: 'public.portfolio_stocks',
    name: 'zz_portfolio_stocks_legacy_delete',
    always: true,
    create: `create trigger zz_portfolio_stocks_legacy_delete before delete on public.portfolio_stocks
      for each row execute function portfolio_guard.legacy_delete_guard()`,
  },
  {
    id: 'HOLD-TRUNCATE',
    table: 'public.portfolio_stocks',
    name: 'zz_portfolio_stocks_legacy_truncate',
    always: true,
    create: `create trigger zz_portfolio_stocks_legacy_truncate before truncate on public.portfolio_stocks
      for each statement execute function portfolio_guard.legacy_delete_guard()`,
  },
  {
    id: 'HOLD-PRESERVE',
    table: 'public.portfolio_stocks',
    name: 'zz_portfolio_stocks_legacy_preserve',
    always: true,
    create: `create trigger zz_portfolio_stocks_legacy_preserve before insert or update or delete on public.portfolio_stocks
      for each row execute function portfolio_guard.legacy_share_preserve()`,
  },
  {
    id: 'HOLD-GATE',
    table: 'public.portfolio_stocks',
    name: 'zzz_portfolio_stocks_gate',
    always: false,
    create: `create trigger zzz_portfolio_stocks_gate before insert or update or delete on public.portfolio_stocks
      for each row execute function portfolio_guard.holding_gate()`,
  },
  {
    id: 'PARENT-DELETE',
    table: 'public.portfolios',
    name: 'zz_portfolios_parent_delete',
    always: true,
    create: `create trigger zz_portfolios_parent_delete before delete on public.portfolios
      for each row execute function portfolio_guard.portfolio_parent_guard()`,
  },
  {
    id: 'PARENT-TRUNCATE',
    table: 'public.portfolios',
    name: 'zz_portfolios_parent_truncate',
    always: true,
    create: `create trigger zz_portfolios_parent_truncate before truncate on public.portfolios
      for each statement execute function portfolio_guard.portfolio_parent_guard()`,
  },
];

const FUNCTIONS = [
  'portfolio_guard.legacy_delete_guard()',
  'portfolio_guard.legacy_share_preserve()',
  'portfolio_guard.holding_gate()',
  'portfolio_guard.legacy_unresolved(public.portfolio_stocks)',
  'portfolio_guard.portfolio_parent_guard()',
];

const cl = await startCluster(bin, port);
const evidence = {
  kind: 'local-postgresql-17-scope-b-restore-verify-v3',
  note: 'Local evidence only. Not production evidence. Historical revised-v2 evidence was not overwritten.',
  started_at: new Date().toISOString(),
  checks,
};

try {
  evidence.server_version = (await cl.c.query('select version()')).rows[0].version;
  check('ENV', 'PostgreSQL 17 on loopback', /^PostgreSQL 17\./.test(evidence.server_version), evidence.server_version);

  await cl.c.query(bindSql(fs.readFileSync(path.join(frozen, 'candidate/sql/00_bind_rehearsal_identity.sql'), 'utf8'), LOCAL_REF));
  await cl.c.query(fs.readFileSync(path.join(frozen, 'candidate/sql/01_schema_fixture.sql'), 'utf8'));
  await cl.su.query(`insert into auth.users (id, email, email_confirmed_at) values ($1, 'b1-restore-v3@example.invalid', now())`, [USER]);
  await cl.su.query(`insert into b1_rehearsal.synthetic_users (user_id, label) values ($1, 'restore-v3')`, [USER]);
  await cl.c.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: USER, role: 'authenticated' })]);
  await cl.c.query(`insert into public.portfolios (id, user_id, name) values ($1, $2, 'restore')`, [PORTFOLIO, USER]);
  await cl.c.query(`insert into public.portfolio_stocks (id, portfolio_id, ticker, allocation, amount, shares) values ($1, $2, 'AAA', 100, 100, null)`, [HOLDING, PORTFOLIO]);
  await cl.c.query(`select set_config('request.jwt.claims', '', false)`);
  await cl.c.query(fs.readFileSync(path.join(revised, 'sql/scope_b_deletion_only_v2.sql'), 'utf8'));

  const baseline = await restore(cl.c, 'sql/scope_b_restore_verify_v3.sql', 'scope_b_restore_verify_v3');
  evidence.baseline = baseline;
  check('RESTORE-PASS', 'candidate restore verifier v3 passes after local revised-v2 install',
    baseline.passed === true && baseline.ledger_identity === 'scope_b_deletion_only_v2'
      && baseline.orphaned_holdings === 0 && baseline.orphaned_portfolios === 0,
    baseline);

  const productionOnCandidate = await restore(cl.c, 'production/scope_b_production_restore_verify_v3.sql', 'scope_b_production_restore_verify_v3');
  evidence.production_on_candidate = productionOnCandidate;
  check('PROD-LEDGER-MISMATCH', 'production restore verifier v3 fails on the candidate ledger identity',
    productionOnCandidate.passed === false
      && productionOnCandidate.ledger_identity === 'scope_b_production_deletion_v2'
      && productionOnCandidate.checks.production_ledger_recorded === false,
    productionOnCandidate);

  const functionDefs = {};
  for (const sig of FUNCTIONS) {
    functionDefs[sig] = (await cl.c.query(`select pg_catalog.pg_get_functiondef($1::regprocedure) as def`, [sig])).rows[0].def;
  }

  for (const trig of TRIGGERS) {
    await expectFail(
      cl.c,
      `DROP-${trig.id}`,
      `dropping ${trig.name} fails restore verification`,
      () => cl.c.query(`drop trigger ${trig.name} on ${trig.table}`),
      async () => {
        await cl.c.query(trig.create);
        if (trig.always) await cl.c.query(`alter table ${trig.table} enable always trigger ${trig.name}`);
      },
    );
    await expectFail(
      cl.c,
      `ALTER-${trig.id}`,
      `altering ${trig.name} enablement fails restore verification`,
      () => cl.c.query(trig.always
        ? `alter table ${trig.table} enable trigger ${trig.name}`
        : `alter table ${trig.table} enable always trigger ${trig.name}`),
      () => cl.c.query(trig.always
        ? `alter table ${trig.table} enable always trigger ${trig.name}`
        : `alter table ${trig.table} enable trigger ${trig.name}`),
    );
  }

  await expectFail(
    cl.c,
    'UNEXPECTED-TRIGGER',
    'an unexpected Scope B trigger fails restore verification',
    async () => {
      await cl.c.query(`create trigger zz_unexpected_restore_probe before delete on public.portfolios
        for each row execute function portfolio_guard.portfolio_parent_guard()`);
    },
    () => cl.c.query(`drop trigger zz_unexpected_restore_probe on public.portfolios`),
  );

  for (const sig of FUNCTIONS) {
    const short = sig.replace(/\(.*\)$/, '').split('.').pop();
    await expectFail(
      cl.c,
      `ALTER-FN-${short}`,
      `altering ${sig} fails restore verification`,
      async () => {
        if (sig.includes('legacy_unresolved')) {
          await cl.c.query(`create or replace function portfolio_guard.legacy_unresolved(h public.portfolio_stocks) returns boolean language sql immutable set search_path = '' as $$ select false $$`);
        } else {
          await cl.c.query(`create or replace function ${sig} returns trigger language plpgsql security definer set search_path = '' as $$ begin return coalesce(new, old); end $$`);
        }
      },
      () => cl.c.query(functionDefs[sig]),
    );
  }

  const FUNCTION_DROPS = [
    {
      sig: 'portfolio_guard.legacy_delete_guard()',
      dropTriggers: [
        'drop trigger zz_portfolio_stocks_legacy_delete on public.portfolio_stocks',
        'drop trigger zz_portfolio_stocks_legacy_truncate on public.portfolio_stocks',
      ],
      restoreTriggers: [
        `create trigger zz_portfolio_stocks_legacy_delete before delete on public.portfolio_stocks for each row execute function portfolio_guard.legacy_delete_guard()`,
        `alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_delete`,
        `create trigger zz_portfolio_stocks_legacy_truncate before truncate on public.portfolio_stocks for each statement execute function portfolio_guard.legacy_delete_guard()`,
        `alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_truncate`,
      ],
    },
    {
      sig: 'portfolio_guard.legacy_share_preserve()',
      dropTriggers: ['drop trigger zz_portfolio_stocks_legacy_preserve on public.portfolio_stocks'],
      restoreTriggers: [
        `create trigger zz_portfolio_stocks_legacy_preserve before insert or update or delete on public.portfolio_stocks for each row execute function portfolio_guard.legacy_share_preserve()`,
        `alter table public.portfolio_stocks enable always trigger zz_portfolio_stocks_legacy_preserve`,
      ],
    },
    {
      sig: 'portfolio_guard.holding_gate()',
      dropTriggers: ['drop trigger zzz_portfolio_stocks_gate on public.portfolio_stocks'],
      restoreTriggers: [
        `create trigger zzz_portfolio_stocks_gate before insert or update or delete on public.portfolio_stocks for each row execute function portfolio_guard.holding_gate()`,
      ],
    },
    {
      sig: 'portfolio_guard.legacy_unresolved(public.portfolio_stocks)',
      dropTriggers: [],
      restoreTriggers: [],
      blockedByDependents: true,
    },
    {
      sig: 'portfolio_guard.portfolio_parent_guard()',
      dropTriggers: [
        'drop trigger zz_portfolios_parent_delete on public.portfolios',
        'drop trigger zz_portfolios_parent_truncate on public.portfolios',
      ],
      restoreTriggers: [
        `create trigger zz_portfolios_parent_delete before delete on public.portfolios for each row execute function portfolio_guard.portfolio_parent_guard()`,
        `alter table public.portfolios enable always trigger zz_portfolios_parent_delete`,
        `create trigger zz_portfolios_parent_truncate before truncate on public.portfolios for each statement execute function portfolio_guard.portfolio_parent_guard()`,
        `alter table public.portfolios enable always trigger zz_portfolios_parent_truncate`,
      ],
    },
  ];

  for (const fn of FUNCTION_DROPS) {
    const short = fn.sig.replace(/\(.*\)$/, '').split('.').pop();
    if (fn.blockedByDependents) {
      await expectFail(
        cl.c,
        `DROP-FN-${short}`,
        `dropping ${fn.sig} fails restore verification`,
        () => cl.c.query(`drop function ${fn.sig}`),
        async () => {
          await cl.c.query(functionDefs[fn.sig]);
          await cl.c.query(`revoke all on function ${fn.sig} from public, anon, authenticated, service_role`);
        },
      );
      continue;
    }
    await expectFail(
      cl.c,
      `DROP-FN-${short}`,
      `dropping ${fn.sig} fails restore verification`,
      async () => {
        for (const sql of fn.dropTriggers) await cl.c.query(sql);
        await cl.c.query(`drop function ${fn.sig}`);
      },
      async () => {
        await cl.c.query(functionDefs[fn.sig]);
        await cl.c.query(`revoke all on function ${fn.sig} from public, anon, authenticated, service_role`);
        for (const sql of fn.restoreTriggers) await cl.c.query(sql);
      },
    );
  }

  await expectFail(
    cl.c,
    'DROP-LEDGER',
    'dropping the candidate ledger entry fails restore verification',
    () => cl.c.query(`delete from public.x528_migration_ledger where migration_id = 'scope_b_deletion_only_v2'`),
    () => cl.c.query(`insert into public.x528_migration_ledger (migration_id, notes) values ('scope_b_deletion_only_v2', 'restored for local restore-verifier validation')`),
  );

  await expectFail(
    cl.c,
    'ALTER-LEDGER',
    'altering the candidate ledger identity fails restore verification',
    () => cl.c.query(`update public.x528_migration_ledger set migration_id = 'scope_b_production_deletion_v2' where migration_id = 'scope_b_deletion_only_v2'`),
    () => cl.c.query(`update public.x528_migration_ledger set migration_id = 'scope_b_deletion_only_v2' where migration_id = 'scope_b_production_deletion_v2'`),
  );

  await cl.c.query('begin');
  await cl.c.query(`set local session_replication_role = replica`);
  await cl.c.query(`delete from auth.users where id = $1`, [USER]);
  await cl.c.query('commit');
  await cl.c.query(`set session_replication_role = origin`);
  const orphaned = await restore(cl.c, 'sql/scope_b_restore_verify_v3.sql', 'scope_b_restore_verify_v3');
  check('ORPHAN-PORTFOLIO', 'orphaned portfolios make restore verification fail',
    orphaned.passed === false && orphaned.orphaned_portfolios >= 1 && orphaned.checks.no_orphaned_portfolios === false,
    orphaned);
} catch (e) {
  check('EXCEPTION', 'validation completed without unexpected error', false, { message: e.message, stack: e.stack });
} finally {
  evidence.finished_at = new Date().toISOString();
  evidence.passed = checks.every((c) => c.ok);
  evidence.failed = checks.filter((c) => !c.ok).map((c) => c.id);
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'local-pg17-restore-verify-v3.json'), JSON.stringify(evidence, null, 2));
  await cl.stop();
  if (!evidence.passed) process.exitCode = 1;
}
