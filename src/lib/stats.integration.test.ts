import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { db } from "@/db";
import { players, games, gamePlayers, turns, darts } from "@/db/schema";
import { type Dart, MISS, visitTotal } from "./darts/board";
import { buildRecords } from "./darts/records";
import { headToHead, leaderboard, playerStats } from "./queries";

vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("@/db/schema");
  return { db: drizzle({ schema }) };
});

const client = db.$client as unknown as PGlite;
const a = crypto.randomUUID(), b = crypto.randomUUID();
beforeAll(async () => {
  for (const migration of ["0000_init", "0001_features_batch_1"]) {
    await client.exec(readFileSync(`drizzle/${migration}.sql`, "utf8"));
  }
  await db.insert(players).values([a, b].map((id) => ({ id, name: id, userId: id, color: "red" })));
});
afterAll(async () => { await client.close(); });

async function save(out: "double" | "single" | "master", throws: Dart[], legs = 1) {
  const config = { startScore: 101, out, sets: 1, legs };
  const id = crypto.randomUUID();
  const records = buildRecords("x01", config, [a, b], throws);
  await db.insert(games).values({ id, kind: "match", mode: "x01", config, darts: throws,
    startedAt: new Date(), status: records.finished ? "finished" : "stopped", winnerId: records.winner });
  await db.insert(gamePlayers).values(records.players.map((p) => ({ ...p, gameId: id })));
  await db.insert(turns).values(records.turns.map((t) => ({ ...t, gameId: id })));
  if (records.darts.length) await db.insert(darts).values(records.darts.map((d) => ({ ...d, gameId: id })));
  return id;
}

it("agrees across profile, leaderboard and head-to-head for early busts, mixed outs and stopped matches", async () => {
  const zero = visitTotal(0);
  // 20 left, one-dart bust, three misses, then S5 S5 D5. Dart nine is the second S5.
  await save("double", [visitTotal(81), zero, { s: 20, m: 3 }, zero, MISS, MISS, MISS, zero,
    { s: 5, m: 1 }, { s: 5, m: 1 }, { s: 5, m: 2 }]);
  await save("single", [visitTotal(101)]);
  await save("double", [visitTotal(101), visitTotal(90)], 2);
  const profile = await playerStats(a, "match", "all");
  const row = (await leaderboard("all")).find((r) => r.playerId === a)!;
  const h = await headToHead(a, b);
  expect(profile.matches).toMatchObject({ played: 2, won: 2, legsPlayed: 2 });
  expect((await playerStats(a, "all", "all")).matches.legsPlayed).toBe(2);
  expect(row.matches).toBe(2);
  expect(h.matches).toBe(2);
  for (const stats of [row, profile.scoring, h.a]) {
    expect(stats.average).toBeCloseTo(202 * 3 / 13);
    expect(stats.highestCheckout).toBe(101);
    expect(stats.checkoutPct).toBeCloseTo(100 / 6);
  }
  expect(row.first9).toBe(48);
  expect(profile.scoring.first9).toBe(row.first9);

  // The cut through a total must exclude only this leg from first nine.
  await save("double", [visitTotal(81), zero, { s: 20, m: 3 }, zero,
    visitTotal(0, { atDouble: 3 }), zero, visitTotal(20)]);
  expect((await playerStats(a, "match", "all")).scoring.first9).toBe(48);
  expect((await leaderboard("all")).find((r) => r.playerId === a)?.first9).toBe(48);

  const master = await save("master", [visitTotal(71), zero, { s: 10, m: 3 }]);
  await db.update(turns).set({ atDouble: 1 }).where(eq(turns.gameId, master));
  await db.update(darts).set({ atDouble: true, target: 15, hit: true }).where(eq(darts.gameId, master));
  const mixed = await playerStats(a, "match", "30d");
  expect(mixed.doubles.has(15)).toBe(false);
  expect(mixed.scoring.checkoutAttempts).toBe(11);
  expect(mixed.scoring.first9).toBeCloseTo(293 * 3 / 16);
  await db.update(games).set({ finishedAt: new Date("2020-01-01") }).where(eq(games.id, master));
  expect((await leaderboard("30d")).find((r) => r.playerId === a)?.matches).toBe(3);
});
