import { describe, expect, it } from "vitest";
import { type Dart, visitTotal } from "../darts/board";
import { pairName, throwerOf } from "../darts/sides";
import { CONFLICT, applyOp, asGame, bracketOrder, champion, createTournament, isSaveable, matchState, playerIn, roundRobin, scoreBySlot, slotLabel, standings, upNext } from "./engine";
import type { Tournament, TournamentOp, TournamentSettings } from "./types";

const SETTINGS: TournamentSettings = {
  format: "league",
  game: { mode: "x01", config: { startScore: 101, out: "single", legs: 1, sets: 1 } },
  ranked: false,
  twice: false,
  qualifiers: 2,
  finalLength: null,
  thirdPlace: false,
};
const people = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: `P${i + 1}`, color: "#fff" }));

function make(n: number, settings: Partial<TournamentSettings> = {}): Tournament {
  let id = 0;
  return createTournament({ id: "t", name: "Test", players: people(n), settings: { ...SETTINGS, ...settings } }, () => `m${++id}`);
}
function run(t: Tournament, ...ops: TournamentOp[]): Tournament {
  for (const op of ops) {
    const r = applyOp(t, op);
    if (!r.ok) throw new Error(`${op.type}: ${r.error}`);
    t = r.tournament;
  }
  return t;
}
const T = (total: number, t: number): Dart => ({ ...visitTotal(total, { darts: 3 }), t });
/** The slot-0 or slot-1 player wins a leg of 101, straight out. */
function play(t: Tournament, matchId: string, winner: 0 | 1, first: 0 | 1 = 0): Tournament {
  t = run(t, { type: "start", matchId, first });
  const darts = first === winner ? [T(60, 1), T(26, 2), T(41, 3)] : [T(26, 1), T(60, 2), T(26, 3), T(41, 4)];
  return run(t, ...darts.map((dart, seq) => ({ type: "throw", matchId, seq, dart }) as const), { type: "confirm", matchId });
}
const names = (t: Tournament, m: Tournament["matches"][number]) => m.slots.map((s) => playerIn(t, s)?.name ?? slotLabel(t, s));

describe("fixtures", () => {
  it.each([2, 3, 4, 5, 8, 11])("a league of %i has everyone meet once, and nobody twice in a round", (n) => {
    const rounds = roundRobin(people(n).map((p) => p.id));
    const pairs = rounds.flat().map((p) => [...p].sort().join());
    expect(pairs).toHaveLength((n * (n - 1)) / 2);
    expect(new Set(pairs).size).toBe(pairs.length);
    for (const r of rounds) expect(new Set(r.flat()).size).toBe(r.length * 2);
  });

  it("meets twice when asked", () => {
    expect(make(4, { twice: true }).matches).toHaveLength(12);
  });

  it("keeps the top seeds apart", () => {
    expect(bracketOrder(8)).toEqual([0, 7, 3, 4, 1, 6, 2, 5]);
  });

  it.each([2, 3, 5, 6, 7, 8, 13, 32])("a ladder of %i needs one match fewer than it has players, and ends in the final", (n) => {
    const t = make(n, { format: "knockout" });
    expect(t.matches).toHaveLength(n - 1);
    expect(t.matches.at(-1)!.name).toBe("Final");
    // Nobody waits on a match that comes later.
    let done = t;
    for (const m of t.matches) done = run(done, { type: "walkover", matchId: m.id, winner: 0 });
    expect(champion(done)?.name).toBe("P1");
  });

  it("gives byes to the best seeds", () => {
    const t = make(6, { format: "knockout" });
    expect(t.matches.slice(0, 2).map((m) => names(t, m))).toEqual([["P4", "P5"], ["P3", "P6"]]);
    expect(names(t, t.matches[2])).toEqual(["P1", "Winner, quarter-final 1"]);
  });

  it("plays for third before a longer final", () => {
    const t = make(4, { format: "knockout", thirdPlace: true, finalLength: 3 });
    expect(t.matches.map((m) => m.name)).toEqual(["Semi-final 1", "Semi-final 2", "Third place", "Final"]);
    expect(t.matches.map((m) => m.game.config.legs)).toEqual([1, 1, 1, 3]);
  });

  it("has no match for third with three players", () => {
    expect(make(3, { format: "knockout", thirdPlace: true }).matches).toHaveLength(2);
  });
});

describe("a tournament played through", () => {
  it("sends the league's best to the final once the league is over", () => {
    let t = make(3, { format: "league_knockout" });
    const final = t.matches.at(-1)!;
    expect(names(t, final)).toEqual(["1st in the league", "2nd in the league"]);
    expect(upNext(t).map((m) => m.id)).not.toContain(final.id);
    // P3 beats everyone, P2 beats P1.
    for (const m of t.matches.slice(0, 3)) {
      const [a, b] = names(t, m);
      t = play(t, m.id, a > b ? 0 : 1, 1);
    }
    expect(standings(t).map((s) => [s.player.name, s.won, s.legsFor - s.legsAgainst])).toEqual([["P3", 2, 2], ["P2", 1, 0], ["P1", 0, -2]]);
    expect(names(t, final)).toEqual(["P3", "P2"]);
    expect(champion(t)).toBeNull();
    t = play(t, final.id, 1);
    expect(champion(t)?.name).toBe("P2");
  });

  it("lists the players in throwing order and still credits the right one", () => {
    let t = make(2);
    const id = t.matches[0].id;
    t = run(t, { type: "start", matchId: id, first: 1 });
    expect(asGame(t, t.matches[0])!.players.map((p) => p.name)).toEqual(["P2", "P1"]);
    t = play(run(t, { type: "reset", matchId: id }), id, 0, 1);
    expect(t.matches[0].result).toEqual({ winner: 0, walkover: false });
    expect(standings(t)[0].player.name).toBe("P1");
  });

  it("settles a tie between two by who won their match", () => {
    let t = make(4);
    // P1 and P2 win two each with the same legs, and P2 beat P1.
    const wins: Record<string, string> = { "P1,P2": "P2", "P1,P3": "P1", "P1,P4": "P1", "P2,P3": "P3", "P2,P4": "P2", "P3,P4": "P4" };
    for (const m of t.matches) {
      const pair = names(t, m);
      t = run(t, { type: "walkover", matchId: m.id, winner: pair.indexOf(wins[[...pair].sort().join()]) as 0 | 1 });
    }
    expect(standings(t).slice(0, 2).map((s) => s.player.name)).toEqual(["P2", "P1"]);
  });
});

describe("changes", () => {
  const started = () => {
    const t = make(3);
    return run(t, { type: "start", matchId: "m1", first: 0 });
  };

  it("takes a repeated message once", () => {
    const op = { type: "throw", matchId: "m1", seq: 0, dart: { s: 20, m: 1, t: 5 } } as const;
    const once = run(started(), op);
    const twice = applyOp(once, op);
    expect(twice).toEqual({ ok: true, tournament: once });
    expect(twice.ok && twice.tournament).toBe(once);
    const undo = { type: "undo", matchId: "m1", seq: 0 } as const;
    expect(run(once, undo, undo).matches[0].darts).toEqual([]);
  });

  it("refuses a dart another device got in first", () => {
    const t = run(started(), { type: "throw", matchId: "m1", seq: 0, dart: { s: 20, m: 1, t: 5 } });
    expect(applyOp(t, { type: "throw", matchId: "m1", seq: 0, dart: { s: 20, m: 1, t: 6 } })).toEqual({ ok: false, error: CONFLICT });
    expect(applyOp(t, { type: "throw", matchId: "m1", seq: 2, dart: { s: 20, m: 1, t: 6 } }).ok).toBe(false);
  });

  it("has one match on the board at a time, and only confirms one that's over", () => {
    const t = started();
    expect(applyOp(t, { type: "start", matchId: "m2", first: 0 }).ok).toBe(false);
    expect(applyOp(t, { type: "confirm", matchId: "m1" }).ok).toBe(false);
    expect(applyOp(t, { type: "throw", matchId: "m2", seq: 0, dart: { s: 20, m: 1 } }).ok).toBe(false);
  });

  it("can undo the winning dart until the result is confirmed", () => {
    let t = started();
    t = run(t, ...[T(60, 1), T(0, 2), T(41, 3)].map((dart, seq) => ({ type: "throw", matchId: "m1", seq, dart }) as const));
    expect(applyOp(t, { type: "walkover", matchId: "m1", winner: 1 }).ok).toBe(false);
    t = run(t, { type: "undo", matchId: "m1", seq: 2 });
    expect(applyOp(t, { type: "confirm", matchId: "m1" }).ok).toBe(false);
  });

  it("refuses to confirm over a walkover another device gave", () => {
    const t = run(make(2, { format: "knockout" }), { type: "walkover", matchId: "m1", winner: 1 });
    expect(applyOp(t, { type: "confirm", matchId: "m1" })).toEqual({ ok: false, error: CONFLICT });
  });

  it("shows a walkover in sets when the match is played in sets", () => {
    const game = { mode: "x01" as const, config: { startScore: 101 as const, out: "single" as const, legs: 3, sets: 2 } };
    const t = run(make(2, { format: "knockout", game }), { type: "walkover", matchId: "m1", winner: 1 });
    expect(scoreBySlot(t.matches[0])).toEqual([0, 2]);
  });

  it("takes back a walkover, but not once a later match was played on it", () => {
    let t = make(4, { format: "knockout" });
    t = run(t, { type: "walkover", matchId: "m1", winner: 0 });
    expect(run(t, { type: "reset", matchId: "m1" }).matches[0].result).toBeNull();
    t = run(t, { type: "walkover", matchId: "m2", winner: 0 }, { type: "start", matchId: "m3", first: 0 });
    expect(applyOp(t, { type: "reset", matchId: "m1" }).ok).toBe(false);
  });

  it("frees the board when a player drops out mid-match", () => {
    const t = run(started(), { type: "throw", matchId: "m1", seq: 0, dart: { s: 20, m: 1 } }, { type: "walkover", matchId: "m1", winner: 1 });
    expect(t.activeId).toBeNull();
    expect(t.matches[0]).toMatchObject({ darts: [], result: { winner: 1, walkover: true } });
  });
});

describe("pairs", () => {
  const [a, b, c, d] = people(4);
  const pair = (id: string, ...members: typeof a[]) => ({ id, name: pairName(members), color: "#fff", members });
  const begin = (legs = 1) => {
    let id = 0;
    const game = { mode: "x01" as const, config: { startScore: 101, out: "single" as const, legs, sets: 1 } };
    const t = createTournament({ id: "t", name: "T", players: [pair("x", a, b), pair("y", c, d)], settings: { ...SETTINGS, game } }, () => `m${++id}`);
    return run(t, { type: "start", matchId: "m1", first: 0 });
  };
  const visits = (t: Tournament, ...totals: number[]) =>
    run(t, ...totals.map((n, i) => ({ type: "throw", matchId: "m1", seq: t.matches[0].darts.length + i, dart: T(n, i) }) as const));
  const throwers = (t: Tournament) => {
    const state = matchState(t.matches[0]);
    const sides = asGame(t, t.matches[0])!.players;
    return state.turns.map((turn, i) => throwerOf(sides[turn.player], state, turn.player, i).name);
  };

  it("share a score and take turns, a visit each", () => {
    const t = visits(begin(), 26, 0, 26, 0);
    expect(throwers(t)).toEqual(["P1", "P3", "P2", "P4"]);
    const state = matchState(t.matches[0]);
    expect((state as { remaining: number[] }).remaining).toEqual([49, 101]);
    const sides = asGame(t, t.matches[0])!.players;
    expect(sides.map((p, i) => throwerOf(p, state, i).name)).toEqual(["P1", "P3"]);
  });

  it("keep their order into the next leg, whoever won the last", () => {
    // P1 finishes the first leg, so P2 is next for the pair, after P3's side opens.
    expect(throwers(visits(begin(2), 60, 0, 41, 0, 0))).toEqual(["P1", "P3", "P2", "P4", "P1"]);
  });

  it("knows who's at the oche in the middle of a visit", () => {
    const t = run(visits(begin(), 26, 0), { type: "throw", matchId: "m1", seq: 2, dart: { s: 20, m: 1 } });
    const state = matchState(t.matches[0]);
    expect(throwerOf(asGame(t, t.matches[0])!.players[0], state, 0).name).toBe("P2");
  });

  it("don't lose their place to a bust or an undo", () => {
    // P1 busts; it still counts as their visit.
    const t = visits(begin(), 180, 0, 26);
    expect(throwers(t)).toEqual(["P1", "P3", "P2"]);
    const back = run(t, { type: "undo", matchId: "m1", seq: 2 });
    expect(throwerOf(asGame(back, back.matches[0])!.players[0], matchState(back.matches[0]), 0).name).toBe("P2");
  });

  it("take turns in cricket too, across legs", () => {
    let id = 0;
    const game = { mode: "cricket" as const, config: { variant: "standard" as const, legs: 2 } };
    let t = createTournament({ id: "t", name: "T", players: [pair("x", a, b), pair("y", c, d)], settings: { ...SETTINGS, game } }, () => `m${++id}`);
    t = run(t, { type: "start", matchId: "m1", first: 0 });
    const miss = [0, 0, 0].map(() => ({ s: 0, m: 0 }) as Dart);
    const treble = (...ns: number[]) => ns.map((s) => ({ s, m: 3 }) as Dart);
    const darts = [...treble(20, 19, 18), ...miss, ...treble(17, 16, 15), ...miss, { s: 25, m: 2 } as Dart, { s: 25, m: 1 } as Dart, ...miss, ...miss];
    t = run(t, ...darts.map((dart, seq) => ({ type: "throw", matchId: "m1", seq, dart }) as const));
    // P1 closes the bull in their second visit; the other pair opens the next leg.
    expect(throwers(t)).toEqual(["P1", "P3", "P2", "P4", "P1", "P3", "P2"]);
  });

  it("win and lose together, and stay out of personal stats", () => {
    const t = run(visits(begin(), 60, 0, 41), { type: "confirm", matchId: "m1" });
    expect(champion(t)?.name).toBe("P1 & P2");
    expect(isSaveable(t, t.matches[0])).toBe(false);
    const singles = play(make(2), "m1", 0);
    expect(isSaveable(singles, singles.matches[0])).toBe(true);
  });
});
