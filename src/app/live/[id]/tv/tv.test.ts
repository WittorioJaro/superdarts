import { describe, expect, it } from "vitest";
import { type Dart, visitTotal } from "@/lib/darts/board";
import { replay } from "@/lib/darts/modes";
import type { X01Config } from "@/lib/darts/modes/x01";
import { applyOp, asGame, createTournament, matchState } from "@/lib/tournament/engine";
import type { TournamentOp } from "@/lib/tournament/types";
import { factsFor } from "./facts";
import { decider, visitsOf } from "./scoreboard";

const config: X01Config = { startScore: 101, out: "double", legs: 2, sets: 1 };
const after = (darts: Dart[], c: Partial<X01Config> = {}) => replay("x01", { ...config, ...c }, 2, darts);
const T = (n: number) => visitTotal(n);
const leg = [T(61), T(0), { s: 20, m: 2 } as Dart];

describe("the call for a dart that decides something", () => {
  it("comes only when one dart is enough", () => {
    expect(decider(after([]), config)).toBeNull();
    expect(decider(after([T(61), T(0)]), config)).toBe("Leg dart");
    expect(decider(after([T(61), T(0), { s: 1, m: 1 }]), config)).toBeNull(); // 39 left takes two.
  });

  it("says what's at stake", () => {
    // The other side opens the second leg.
    const second = [...leg, T(0), T(61), T(0)];
    expect(decider(after(second), config)).toBe("Match dart");
    expect(decider(after(second, { sets: 2 }), { ...config, sets: 2 })).toBe("Set dart");
  });
});

it("lists a side's finished visits, latest first, without the one being thrown", () => {
  const state = after([T(20), T(1), T(30), T(2), { s: 5, m: 1 }]);
  expect(visitsOf(state, 0).map((v) => v.turn.points)).toEqual([30, 20]);
  expect(visitsOf(state, 1).map((v) => v.turn.points)).toEqual([2, 1]);
});

it("credits the best visit to the partner who threw it, and leaves out busts and open visits", () => {
  const [a, b, c, d] = ["Ann", "Bob", "Cat", "Dan"].map((name) => ({ id: name, name, color: "#fff" }));
  const pair = (id: string, ...members: (typeof a)[]) => ({ id, name: members.map((m) => m.name).join(" & "), color: "#fff", members });
  let t = createTournament(
    { id: "t", name: "T", players: [pair("x", a, b), pair("y", c, d)], settings: { format: "league", game: { mode: "x01", config }, ranked: false, twice: false, qualifiers: 2, finalLength: null, thirdPlace: false } },
    () => "m",
  );
  const darts: Dart[] = [T(20), T(140), T(45), T(10), { s: 20, m: 3 }];
  const ops: TournamentOp[] = [{ type: "start", matchId: "m", first: 0 }, ...darts.map((dart, seq) => ({ type: "throw", matchId: "m", seq, dart }) as const)];
  for (const op of ops) {
    const r = applyOp(t, op);
    if (!r.ok) throw new Error(r.error);
    t = r.tournament;
  }
  const facts = factsFor(t, { game: asGame(t, t.matches[0])!, state: matchState(t.matches[0]) });
  expect(facts).toContainEqual({ label: "Best visit so far", text: "45 by Bob" });
  expect(facts.map((f) => f.label)).not.toContain("Visits of 100 or more");
});
