import { beforeEach, describe, expect, it, vi } from "vitest";
import { fatigue, ghostModel, goodDarts, practiceTargets, targetSpread } from "./queries";
import { levelModel } from "./darts/bot";

const mock = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(mock.execute) };
});

beforeEach(() => { mock.execute.mockReset(); });

describe("grouped target history", () => {
  const rows = [
    [20, 3, true, 20, 3, 12], [20, 1, false, 20, 3, 4], [5, 1, false, 20, 3, 3],
    [1, 1, false, 20, 3, 2], [0, 0, false, 20, 3, 1],
    [20, 2, true, 20, 2, 5], [20, 1, false, 20, 2, 6], [0, 0, false, null, 3, 8],
  ];

  it("weights landings by dart count and keeps repeated targets in different rings separate", async () => {
    mock.execute.mockResolvedValue({ rows });
    expect(await targetSpread("player", { s: 20, m: 3 }, "all")).toEqual({
      total: 22, hits: 12, left: 3, right: 2, ring: 4, other: 1,
      landings: [{ s: 0, m: 0, n: 1 }, { s: 1, m: 1, n: 2 }, { s: 5, m: 1, n: 3 },
        { s: 20, m: 1, n: 4 }, { s: 20, m: 3, n: 12 }],
    });
    expect(await practiceTargets("player")).toEqual([
      { s: 20, m: 3, total: 22, hits: 12 }, { s: 20, m: 2, total: 11, hits: 5 },
    ]);
    expect(mock.execute.mock.calls[0][0]).toContain("group by");
  });

  it("returns empty history without invented darts", async () => {
    mock.execute.mockResolvedValue({ rows: [] });
    expect(await practiceTargets("player")).toEqual([]);
    expect((await targetSpread("player", { s: 25, m: 2 }, "30d")).total).toBe(0);
  });
});

describe("ghost aggregates", () => {
  it("preserves scoring and finishing rates, including unknown double targets", async () => {
    mock.execute.mockImplementation(async (query: string) => ({ rows: query.includes('from "darts"')
      ? [[120, 90, 18, 72, 20, 8, 10, 3]] : [[1800, 90]] }));
    expect(await ghostModel("player", "2026-01-01", "2026-02-01")).toEqual({
      trebleRate: 0.2, singleRate: 0.8, doubleRate: 0.4, bullRate: 0.3, label: "Ghost",
    });
    const query = mock.execute.mock.calls.find(([sql]) => sql.includes('from "darts"'))![0];
    expect(query).toContain('"darts"."target" is distinct from 25');
  });

  it("retains the estimated model and per-target sample thresholds", async () => {
    mock.execute.mockImplementation(async (query: string) => ({ rows: query.includes('from "darts"')
      ? [[89, 89, 20, 70, 0, 0, 0, 0]] : [[1800, 90]] }));
    expect(await ghostModel("player", "2026-01-01", "2026-02-01"))
      .toEqual({ ...levelModel(60), label: "Ghost (estimated)" });
    mock.execute.mockImplementation(async (query: string) => ({ rows: query.includes('from "darts"')
      ? [[100, 100, 20, 70, 8, 5, 8, 5]] : [[1800, 90]] }));
    expect(await ghostModel("player", "2026-01-01", "2026-02-01"))
      .toMatchObject({ doubleRate: levelModel(60).doubleRate, bullRate: levelModel(60).bullRate });
  });
});

it("serializes sparse fatigue buckets in time order with a finite final bound", async () => {
  mock.execute.mockResolvedValue({ rows: [[6, 60, 3], [0, 120, 6], [2, 0, 2]] });
  expect(await fatigue("player")).toEqual([
    { fromMinute: 0, toMinute: 5, average: 60, darts: 6 },
    { fromMinute: 10, toMinute: 15, average: 0, darts: 2 },
    { fromMinute: 45, toMinute: Number.MAX_SAFE_INTEGER, average: 60, darts: 3 },
  ]);
  const query = mock.execute.mock.calls[0][0];
  expect(query).toContain('with "session_starts" as');
  expect(query).toContain('min("thrown_at")');
  expect(query).toContain('case when "turns"."bust" then 0');
});

describe("good darts from saved games", () => {
  const x01 = { startScore: 501, out: "double", legs: 1, sets: 1 };
  const twentyFiveOne = [{ s: 20, m: 1 }, { s: 5, m: 1 }, { s: 1, m: 1 }];
  const miss = [{ s: 0, m: 0 }, { s: 0, m: 0 }, { s: 0, m: 0 }];
  // game id, mode, config, darts, this player's seat, players in the game
  const rows = [
    ["g1", "x01", x01, [...twentyFiveOne, ...twentyFiveOne, ...miss, ...twentyFiveOne], 1, 2],
    ["g2", "x01", x01, [...miss, { s: 0, m: 0, v: { total: 26, darts: 3, atDouble: 0 } }], 1, 2],
    ["g3", "scoring", { rounds: 2 }, [...twentyFiveOne, ...twentyFiveOne], 0, 1],
    ["g4", "cricket", { variant: "standard", legs: 1 }, [...twentyFiveOne], 0, 2],
    ["g5", "retired-mode", {}, [...twentyFiveOne], 0, 1],
  ];

  it("replays each saved game and credits only this player's seat", async () => {
    mock.execute.mockResolvedValue({ rows });
    // Seat 1 has two of the first game's three 26s (seat 0 threw the other) and the second game's visit total;
    // seat 0 has two free-throw 26s and a cricket 26. The retired mode can't be replayed, so it adds nothing.
    expect(await goodDarts("player", "all", "all")).toBe(6);
    const query = mock.execute.mock.calls[0][0];
    expect(query).toContain('from "game_players"');
    expect(query).toContain('"games"."darts"');
    expect(query).not.toContain('"games"."kind" =');
    expect(query).not.toContain('"games"."finished_at" >=');
  });

  it("uses the profile's scope and range filters", async () => {
    mock.execute.mockResolvedValue({ rows: [] });
    expect(await goodDarts("player", "match", "30d")).toBe(0);
    const query = mock.execute.mock.calls[0][0];
    expect(query).toContain('"games"."kind" =');
    expect(query).toContain('"games"."finished_at" >=');
    expect(mock.execute.mock.calls[0][1]).toEqual(expect.arrayContaining(["player", "match"]));
  });
  it("skips saved rows it can't replay and still counts the good ones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mock.execute.mockResolvedValue({ rows: [
      ["bad-target", "target", { dartsPerTarget: 3 }, [...twentyFiveOne], 0, 1],
      ["bad-config", "x01", null, [...twentyFiveOne], 0, 1],
      ["bad-darts-shape", "scoring", { rounds: 1 }, { s: 20, m: 1 }, 0, 1],
      ["bad-dart", "scoring", { rounds: 1 }, [{ s: 21, m: 3 }, { s: 5, m: 1 }, { s: 1, m: 1 }], 0, 1],
      ["bad-dart-fields", "scoring", { rounds: 1 }, [null, { s: 5, m: 1 }, { s: 1, m: 1 }], 0, 1],
      ["bad-seat", "scoring", { rounds: 1 }, [...twentyFiveOne], 3, 1],
      ["good", "scoring", { rounds: 1 }, [...twentyFiveOne], 0, 1],
    ] });
    expect(await goodDarts("player", "all", "all")).toBe(1);
    expect(warn).toHaveBeenCalledTimes(6);
    warn.mockRestore();
  });

  it("keeps older saved shapes: a 121 config from before its start setting, and darts without timestamps", async () => {
    // The settings schema fills in the default start of 121, so 20, 5, 1 is a 26 with 95 left.
    mock.execute.mockResolvedValue({ rows: [
      ["old-121", "onetwentyone", { attempts: 10, darts: 9, onFail: "stay" }, [...twentyFiveOne], 0, 1],
    ] });
    expect(await goodDarts("player", "all", "all")).toBe(1);
  });
});
