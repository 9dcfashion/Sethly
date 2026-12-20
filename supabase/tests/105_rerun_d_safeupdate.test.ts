import { beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "./harness";

/*
 * 30-case re-run, group d (20261222040000): the live Supabase project runs pg-safeupdate, which
 * refuses any DELETE or UPDATE without a WHERE clause, even on a temporary table. PGlite does not,
 * so "Courier / freight" (add_landed_cost) passed every test here and failed on the live database
 * with "DELETE requires a WHERE clause" (D27).
 *
 * This checks the functions as they stand after every migration: none may run a DELETE or an
 * UPDATE without a WHERE clause.
 */

let db: Db;

beforeAll(async () => {
  db = await createDb();
}, 240_000);

/** DELETE / UPDATE statements in a function body that have no WHERE before their semicolon. */
function unsafeStatements(source: string): string[] {
  const code = source.replace(/--[^\n]*/g, "");
  const found: string[] = [];
  const re = /\b(delete\s+from|update)\s+[\w."]+/gi;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    const before = code.slice(Math.max(0, m.index - 25), m.index).toLowerCase();
    // "for update", "on update", "do update", "before/after update" are not statements.
    if (/(on|for|before|after|or|do|instead of)\s*$/.test(before)) continue;
    const end = code.indexOf(";", m.index);
    const stmt = code.slice(m.index, end === -1 ? undefined : end);
    if (/\bwhere\b/i.test(stmt)) continue;
    if (/^update/i.test(stmt) && !/\bset\b/i.test(stmt)) continue;
    found.push(stmt.replace(/\s+/g, " ").slice(0, 120));
  }
  return found;
}

describe("pg-safeupdate (re-run D27)", () => {
  it("the scanner spots a DELETE or UPDATE with no WHERE, and passes the safe ones", () => {
    expect(unsafeStatements("begin delete from pg_temp.t; end")).toHaveLength(1);
    expect(unsafeStatements("begin update pg_temp.t set a = 1; end")).toHaveLength(1);
    expect(unsafeStatements("begin delete from pg_temp.t where true; update pg_temp.t set a = 1 where true; end")).toHaveLength(0);
    expect(unsafeStatements("select * from t for update; insert into t values (1) on conflict (id) do update set a = 1;")).toHaveLength(0);
  });

  it("no function in public deletes or updates without a WHERE clause (courier / freight included)", async () => {
    const res = await db.query<{ proname: string; prosrc: string }>(
      `select p.proname, p.prosrc from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prolang in (select oid from pg_language where lanname in ('plpgsql', 'sql'))`,
    );
    const bad = res.rows.flatMap((r) => unsafeStatements(r.prosrc).map((s) => `${r.proname}: ${s}`));
    expect(bad).toEqual([]);
    const landed = res.rows.find((r) => r.proname === "add_landed_cost");
    expect(landed?.prosrc).toContain("delete from pg_temp.landed_split where true");
  });
});
