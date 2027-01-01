import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const DRAFT = readFileSync(path.join(process.cwd(), "supabase", "manual", "b3_unsafe_definer_hardening.sql"), "utf8");
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";
const P1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const P2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** Stage B2 production bodies. Tables are already schema-qualified. */
const PRODUCTION_UNSAFE = `
  create function public.complete_portfolio(p_portfolio_id uuid) returns void
  language plpgsql security definer set search_path = public as $function$
DECLARE
    v_total NUMERIC;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required';
    END IF;

    PERFORM 1
    FROM public.portfolios
    WHERE id = p_portfolio_id
      AND user_id = auth.uid()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Portfolio not found or access denied';
    END IF;

    SELECT COALESCE(SUM(allocation), 0)
    INTO v_total
    FROM public.portfolio_stocks
    WHERE portfolio_id = p_portfolio_id;

    IF ABS(v_total - 100) > 0.0001 THEN
        RAISE EXCEPTION
            'Portfolio allocation must total 100%%. Current total: %',
            v_total;
    END IF;

    UPDATE public.portfolios
    SET status = 'complete'
    WHERE id = p_portfolio_id;
END;
$function$;
  revoke all on function public.complete_portfolio(uuid) from public;
  grant execute on function public.complete_portfolio(uuid) to authenticated;
  create function public.handle_new_user() returns trigger
  language plpgsql security definer set search_path = public as $function$
BEGIN
    INSERT INTO public.profiles (id, display_name)
    VALUES (
        NEW.id,
        NEW.raw_user_meta_data ->> 'display_name'
    );

    RETURN NEW;
END;
$function$;
  create trigger on_auth_user_created after insert on auth.users
    for each row execute function public.handle_new_user();
`;

async function database() {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    grant usage, create on schema public to anon, authenticated;
    create schema auth;
    grant usage on schema auth to anon, authenticated;
    create table auth.users (
      id uuid primary key,
      email text,
      raw_user_meta_data jsonb
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create table public.profiles (
      id uuid primary key references auth.users (id) on delete cascade,
      display_name text
    );
    create table public.portfolios (
      id uuid primary key,
      user_id uuid not null references auth.users (id) on delete cascade,
      status text not null default 'draft'
    );
    create table public.portfolio_stocks (
      id bigint generated always as identity primary key,
      portfolio_id uuid not null references public.portfolios (id) on delete cascade,
      ticker text not null,
      allocation numeric
    );
    create table public.b3_hijack_log (name text, ran_as text);
    grant insert, select on public.b3_hijack_log to public;
  `);
  await db.exec(PRODUCTION_UNSAFE);
  await db.query(
    "insert into auth.users (id, email, raw_user_meta_data) values ($1, 'u1@example.test', '{\"display_name\":\"One\"}'), ($2, 'u2@example.test', '{\"display_name\":\"Two\"}')",
    [U1, U2],
  );
  await db.query("insert into public.portfolios (id, user_id, status) values ($1, $2, 'draft'), ($3, $4, 'draft')", [P1, U1, P2, U2]);
  await db.query("insert into public.portfolio_stocks (portfolio_id, ticker, allocation) values ($1, 'AAPL', 40), ($2, 'MSFT', 100)", [P1, P2]);
  return db;
}

async function as(db: PGlite, role: string, sub: string | null, sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    await db.query("select pg_catalog.set_config('request.jwt.claim.sub', $1, true)", [sub ?? ""]);
    const result = await db.query<Record<string, unknown>>(sql, params);
    await db.exec("commit");
    return result.rows;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function plantAbs(db: PGlite) {
  await db.exec(`
    begin;
    set local role authenticated;
    create function public.abs(v numeric) returns numeric language plpgsql as $$
    begin
      insert into public.b3_hijack_log values ('abs', current_user::text);
      return 0;
    end;
    $$;
    commit;
  `);
}

describe("Stage B3 unsafe SECURITY DEFINER hardening", { concurrency: false }, () => {
  it("keeps the local draft outside supabase/migrations", () => {
    assert.equal(DRAFT.includes("Do not apply to production"), true);
    assert.equal(DRAFT.includes("set search_path = ''"), true);
  });

  it("records the production-equivalent unsafe bodies before the local draft", async () => {
    const db = await database();
    const rows = await db.query<{ proname: string; config: string[] | null }>(`
      select proname, proconfig as config
      from pg_proc
      where proname in ('handle_new_user', 'complete_portfolio')
      order by proname
    `);
    assert.deepEqual(rows.rows, [
      { proname: "complete_portfolio", config: ["search_path=public"] },
      { proname: "handle_new_user", config: ["search_path=public"] },
    ]);
  });

  it("does not let an equal-signature public.abs hijack complete_portfolio", async () => {
    const db = await database();
    await plantAbs(db);
    await assert.rejects(
      as(db, "authenticated", U1, "select public.complete_portfolio($1)", [P1]),
      /Portfolio allocation must total 100/,
    );
    const hijack = await db.query<{ name: string }>("select name from public.b3_hijack_log");
    const status = await db.query<{ status: string }>("select status from public.portfolios where id = $1", [P1]);
    assert.deepEqual(hijack.rows, []);
    assert.equal(status.rows[0]?.status, "draft");
  });

  it("keeps handle_new_user writing public.profiles when a temp profiles table exists", async () => {
    const db = await database();
    await db.exec(`
      create temp table profiles (id uuid, display_name text);
    `);
    await db.query(
      "insert into auth.users (id, email, raw_user_meta_data) values ($1, 'u3@example.test', $2)",
      [U3, { display_name: "Three" }],
    );
    const real = await db.query<{ display_name: string }>("select display_name from public.profiles where id = $1", [U3]);
    const temp = await db.query<{ display_name: string }>("select display_name from pg_temp.profiles where id = $1", [U3]);
    assert.equal(real.rows[0]?.display_name, "Three");
    assert.equal(temp.rows.length, 0);
  });

  it("pins search_path, preserves legitimate completion, and blocks hijack, cross-user, and unauthenticated calls", async () => {
    const db = await database();
    await db.exec(DRAFT);
    const config = await db.query<{ proname: string; config: string[] | null }>(`
      select proname, proconfig as config
      from pg_proc
      where proname in ('handle_new_user', 'complete_portfolio')
      order by proname
    `);
    assert.deepEqual(config.rows, [
      { proname: "complete_portfolio", config: ['search_path=""'] },
      { proname: "handle_new_user", config: ['search_path=""'] },
    ]);

    await plantAbs(db);
    await assert.rejects(
      as(db, "authenticated", U1, "select public.complete_portfolio($1)", [P1]),
      /Portfolio allocation must total 100/,
    );
    const afterReject = await db.query<{ status: string }>("select status from public.portfolios where id = $1", [P1]);
    assert.equal(afterReject.rows[0]?.status, "draft");
    assert.deepEqual((await db.query("select name from public.b3_hijack_log")).rows, []);

    await as(db, "authenticated", U2, "select public.complete_portfolio($1)", [P2]);
    const completed = await db.query<{ status: string }>("select status from public.portfolios where id = $1", [P2]);
    assert.equal(completed.rows[0]?.status, "complete");

    await assert.rejects(
      as(db, "authenticated", U1, "select public.complete_portfolio($1)", [P2]),
      /Portfolio not found or access denied/,
    );
    await assert.rejects(
      as(db, "authenticated", null, "select public.complete_portfolio($1)", [P1]),
      /Authentication required/,
    );
    await assert.rejects(
      as(db, "authenticated", U1, "select public.complete_portfolio($1)", [null]),
      /Portfolio not found or access denied/,
    );
    await assert.rejects(
      as(db, "anon", U1, "select public.complete_portfolio($1)", [P1]),
      /permission denied/,
    );
  });

  it("creates a profile for a new user and does not trust a caller-supplied user id", async () => {
    const db = await database();
    await db.exec(DRAFT);
    const profiles = await db.query<{ id: string; display_name: string }>(
      "select id::text as id, display_name from public.profiles order by display_name",
    );
    assert.deepEqual(profiles.rows, [
      { id: U1, display_name: "One" },
      { id: U2, display_name: "Two" },
    ]);
    await db.query(
      "insert into auth.users (id, email, raw_user_meta_data) values ($1, 'u3@example.test', $2)",
      [U3, { display_name: "Three" }],
    );
    const added = await db.query<{ display_name: string }>(
      "select display_name from public.profiles where id = $1",
      [U3],
    );
    assert.equal(added.rows[0]?.display_name, "Three");

    await db.query(
      "insert into auth.users (id, email, raw_user_meta_data) values ($1, 'u4@example.test', null)",
      ["44444444-4444-4444-8444-444444444444"],
    );
    const missingMeta = await db.query<{ display_name: string | null }>(
      "select display_name from public.profiles where id = $1",
      ["44444444-4444-4444-8444-444444444444"],
    );
    assert.equal(missingMeta.rows[0]?.display_name, null);
  });

  it("rolls back profile creation when the new-user insert cannot complete", async () => {
    const db = await database();
    await db.exec(DRAFT);
    await db.exec(`
      create function public.b3_reject_profile() returns trigger language plpgsql as $$
      begin
        if new.display_name = 'RejectMe' then
          raise exception 'profile rejected';
        end if;
        return new;
      end;
      $$;
      create trigger b3_reject_profile before insert on public.profiles
        for each row execute function public.b3_reject_profile();
    `);
    await assert.rejects(
      db.query(
        "insert into auth.users (id, email, raw_user_meta_data) values ($1, 'u3@example.test', $2)",
        [U3, { display_name: "RejectMe" }],
      ),
      /profile rejected/,
    );
    const users = await db.query("select id from auth.users where id = $1", [U3]);
    const profiles = await db.query("select id from public.profiles where id = $1", [U3]);
    assert.equal(users.rows.length, 0);
    assert.equal(profiles.rows.length, 0);
  });
});
