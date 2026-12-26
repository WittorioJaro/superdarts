import { expect, it } from "vitest";
import { playerStats } from "@/app/play/summary";
import { MISS, visitTotal } from "./board";
import { replay } from "./modes";
import { visitTotalNeeds, x01Init } from "./modes/x01";
import { buildRecords } from "./records";
import { weightedAverage } from "./stats";

const config = { startScore: 301, out: "double", legs: 1, sets: 1 } as const;

it("counts missed doubles on whole visits just like individual throws", () => {
  const opening = [visitTotal(180), visitTotal(81)];
  const state = replay("x01", config, 1, opening);
  expect(visitTotalNeeds(state, config, 0)).toEqual({ darts: false, atDouble: true });
  expect(visitTotalNeeds(x01Init(config, 1), config, 60).atDouble).toBe(false);
  for (const throws of [
    [...opening, MISS, MISS, MISS, { s: 20, m: 2 } as const],
    [...opening, visitTotal(0, { atDouble: 3 }), visitTotal(40, { darts: 1, atDouble: 1 })],
  ]) {
    const stats = playerStats(replay("x01", config, 1, throws), 0);
    const saved = buildRecords("x01", config, ["p"], throws);
    expect(stats).toMatchObject({ checkoutPct: 25, checkouts: 1, checkoutAttempts: 4, darts: 10 });
    expect(saved.turns.reduce((sum, t) => sum + t.atDouble, 0)).toBe(4);
    expect(saved.players[0].average).toBe(stats.average);
  }
});

it("counts every threshold reached and weights games by physical darts", () => {
  const state = replay("x01", { ...config, startScore: 501 }, 1,
    [visitTotal(180), visitTotal(140), visitTotal(100), visitTotal(81, { darts: 2 })]);
  expect(playerStats(state, 0)).toMatchObject({
    first9: 140, bestLeg: 11, n180: 1, n140: 2, n100: 3, n60: 4, highestCheckout: 81,
  });
  expect(weightedAverage([{ points: 501, darts: 11 }, { points: 301, darts: 19 }])).toBeCloseTo(80.2);
});

it("leaves first nine unavailable for free throw or a total split at dart nine", () => {
  expect(playerStats(replay("scoring", { rounds: 1 }, 1, [MISS, MISS, MISS]), 0).first9).toBeNull();
  const state = replay("x01", { ...config, startScore: 101 }, 1,
    [visitTotal(81), { s: 20, m: 3 }, visitTotal(0), visitTotal(20)]);
  expect(playerStats(state, 0).first9).toBeNull();
});

it("skips impossible double attempts but allows no-score busts", () => {
  const c = { ...config, startScore: 170 };
  const state = x01Init(c, 1);
  expect(visitTotalNeeds(state, c, 45).atDouble).toBe(false);
  expect(visitTotalNeeds(state, c, 0).atDouble).toBe(true);
  expect(buildRecords("x01", c, ["p"], [visitTotal(45, { atDouble: 2 })]).turns[0].atDouble).toBe(0);
});

it.each(["single", "master"] as const)("keeps %s finishes separate from doubles", (out) => {
  const state = replay("x01", { ...config, startScore: 101, out }, 1, [visitTotal(101)]);
  expect(playerStats(state, 0, false)).toMatchObject({ highestCheckout: 101, checkouts: 0, checkoutAttempts: 0 });
});

it("requires a reachable double below bull while preserving D20 and bull attempts", () => {
  const opening = visitTotal(72);
  const c = { ...config, startScore: 121 };
  const state = replay("x01", c, 1, [opening]);
  expect(visitTotalNeeds(state, c, 5).atDouble).toBe(false);
  expect(visitTotalNeeds(state, c, 9).atDouble).toBe(true);
  expect(visitTotalNeeds(replay("x01", c, 1, [visitTotal(71)]), c, 5).atDouble).toBe(true);
  const saved = buildRecords("x01", c, ["p"], [opening, visitTotal(5, { atDouble: 1 })]);
  expect(saved.turns[1].atDouble).toBe(0);
});
