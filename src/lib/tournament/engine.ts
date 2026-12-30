import { type Dart, isValidDart, sameDart } from "../darts/board";
import { threeDartAverage } from "../darts/engine";
import { type StateMap, replay } from "../darts/modes";
import type { ActiveGame, GamePlayer } from "../game-store";
import type { Slot, Tournament, TournamentGame, TournamentMatch, TournamentOp, TournamentSettings } from "./types";

/* ------------------------------------------------------------- Fixtures */

/** Everyone against everyone by the circle method, so each round has everybody at most once. */
export function roundRobin(ids: string[]): [string, string][][] {
  const seats: (string | null)[] = ids.length % 2 ? [...ids, null] : [...ids];
  const rounds: [string, string][][] = [];
  for (let r = 0; r < seats.length - 1; r++) {
    const round: [string, string][] = [];
    for (let i = 0; i < seats.length / 2; i++) {
      const a = seats[i];
      const b = seats[seats.length - 1 - i];
      if (a && b) round.push(r % 2 ? [b, a] : [a, b]);
    }
    rounds.push(round);
    seats.splice(1, 0, seats.pop()!);
  }
  return rounds;
}

/** Seeds in bracket order, so 1 and 2 can only meet in the final: 1 8 4 5 2 7 3 6. */
export function bracketOrder(size: number): number[] {
  let order = [0];
  while (order.length < size) order = order.flatMap((s) => [s, order.length * 2 - 1 - s]);
  return order;
}

const roundName = (left: number) => (left === 2 ? "Final" : left === 4 ? "Semi-final" : left === 8 ? "Quarter-final" : `Last ${left}`);

function withLength(game: TournamentGame, length: number | null): TournamentGame {
  if (!length) return game;
  if (game.mode === "cricket") return { ...game, config: { ...game.config, legs: length } };
  return { ...game, config: game.config.sets > 1 ? { ...game.config, sets: length } : { ...game.config, legs: length } };
}

/** The ladder for these entrants, best seed first. Without a full field the best seeds skip the first round. */
function ladder(entrants: Slot[], settings: TournamentSettings, newId: () => string): TournamentMatch[] {
  let size = 2;
  while (size < entrants.length) size *= 2;
  let open: (Slot | null)[] = bracketOrder(size).map((seed) => entrants[seed] ?? null);
  const matches: TournamentMatch[] = [];
  for (let round = 0; open.length > 1; round++) {
    const name = roundName(open.length);
    const next: (Slot | null)[] = [];
    const semis: string[] = [];
    const played = open.length > 2 ? open.filter((s, i) => i % 2 === 0 && s && open[i + 1]).length : 1;
    for (let i = 0; i < open.length; i += 2) {
      const [a, b] = [open[i], open[i + 1]];
      if (!a || !b) {
        next.push(a ?? b);
        continue;
      }
      const id = newId();
      const label = played > 1 ? `${name} ${semis.length + 1}` : name;
      semis.push(id);
      matches.push(newMatch(id, "knockout", round, label, [a, b], open.length === 2 ? withLength(settings.game, settings.finalLength) : settings.game));
      next.push({ winnerOf: id });
    }
    // The match for third goes just before the final. It needs two beaten semi-finalists.
    if (settings.thirdPlace && open.length === 4 && semis.length === 2) {
      matches.push(newMatch(newId(), "knockout", round + 1, "Third place", [{ loserOf: semis[0] }, { loserOf: semis[1] }], settings.game));
    }
    open = next;
  }
  return matches;
}

function newMatch(id: string, stage: TournamentMatch["stage"], round: number, name: string, slots: [Slot, Slot], game: TournamentGame): TournamentMatch {
  return { id, stage, round, name, slots, game, first: 0, startedAt: null, darts: [], result: null, saved: false };
}

export function createTournament(
  input: { id: string; name: string; players: GamePlayer[]; settings: TournamentSettings },
  newId: () => string,
  now = new Date(),
): Tournament {
  const { settings, players } = input;
  const matches: TournamentMatch[] = [];
  if (settings.format !== "knockout") {
    const rounds = roundRobin(players.map((p) => p.id));
    // The return matches swap ends, so the other player is listed first.
    const all = settings.twice ? [...rounds, ...rounds.map((r) => r.map(([a, b]) => [b, a] as [string, string]))] : rounds;
    all.forEach((round, r) => {
      for (const [a, b] of round) matches.push(newMatch(newId(), "league", r, `Round ${r + 1}`, [{ player: a }, { player: b }], settings.game));
    });
  }
  if (settings.format === "knockout") matches.push(...ladder(players.map((p) => ({ player: p.id })), settings, newId));
  if (settings.format === "league_knockout") {
    const n = Math.min(settings.qualifiers, players.length);
    matches.push(...ladder(Array.from({ length: n }, (_, rank) => ({ rank })), settings, newId));
  }
  return { id: input.id, name: input.name, createdAt: now.toISOString(), settings, players, matches, activeId: null, rev: 0 };
}

/* -------------------------------------------------------------- Reading */

/** Played in pairs: two partners share a score and take turns to throw. */
export const inPairs = (t: Pick<Tournament, "players">) => t.players.some((p) => p.members);

/** Whether a match goes into its players' stats. A pair's legs are nobody's own, so those stay in the tournament. */
export const isSaveable = (t: Tournament, m: TournamentMatch) => !!m.result && !m.result.walkover && !inPairs(t);

export type MatchState = StateMap["x01"] | StateMap["cricket"];
// Matches are never changed in place, so a match object's state is worked out once.
const states = new WeakMap<TournamentMatch, MatchState>();

export function matchState(m: TournamentMatch): MatchState {
  let state = states.get(m);
  if (!state) states.set(m, (state = replay(m.game.mode, m.game.config as never, 2, m.darts) as MatchState));
  return state;
}

/** Slot of the player at a place in the throwing order, and the other way round: it's its own inverse. */
export const seat = (m: TournamentMatch, i: number) => (m.first === 0 ? i : 1 - i) as 0 | 1;

function legsBySlot(m: TournamentMatch): [number, number] {
  if (m.result?.walkover) {
    const legs = m.game.config.legs * (m.game.mode === "x01" ? m.game.config.sets : 1);
    return m.result.winner === 0 ? [legs, 0] : [0, legs];
  }
  const s = matchState(m);
  const legs = "totalLegsWon" in s ? s.totalLegsWon : s.legsWon;
  return [legs[seat(m, 0)], legs[seat(m, 1)]];
}

/** The score as it's read out, in slot order: sets when the match is played in sets, legs otherwise. */
export function scoreBySlot(m: TournamentMatch): [number, number] {
  const sets = m.game.mode === "x01" ? m.game.config.sets : 1;
  if (sets > 1 && m.result?.walkover) return m.result.winner === 0 ? [sets, 0] : [0, sets];
  const s = matchState(m);
  if (sets > 1 && "setsWon" in s) return [s.setsWon[seat(m, 0)], s.setsWon[seat(m, 1)]];
  return legsBySlot(m);
}

export interface Standing {
  player: GamePlayer;
  played: number;
  won: number;
  lost: number;
  legsFor: number;
  legsAgainst: number;
  /** 3-dart average over the league, for X01. */
  average: number | null;
}

/** The league table: wins, then leg difference, then legs won, then who won between the two, then average. */
export function standings(t: Tournament): Standing[] {
  const rows = new Map(
    t.players.map((player) => [player.id, { player, played: 0, won: 0, lost: 0, legsFor: 0, legsAgainst: 0, average: null as number | null }]),
  );
  const beat = new Map<string, number>();
  const turns = new Map<string, StateMap["x01"]["turns"]>();
  for (const m of t.matches) {
    if (m.stage !== "league" || !m.result) continue;
    const ids = m.slots.map((s) => ("player" in s ? s.player : "")) as [string, string];
    const legs = legsBySlot(m);
    const state = matchState(m);
    for (const slot of [0, 1] as const) {
      const row = rows.get(ids[slot])!;
      row.played++;
      if (m.result.winner === slot) row.won++;
      else row.lost++;
      row.legsFor += legs[slot];
      row.legsAgainst += legs[1 - slot];
      if (m.game.mode === "x01" && !m.result.walkover) {
        turns.set(ids[slot], [...(turns.get(ids[slot]) ?? []), ...state.turns.filter((turn) => turn.player === seat(m, slot))]);
      }
    }
    const pair = `${ids[m.result.winner]}>${ids[1 - m.result.winner]}`;
    beat.set(pair, (beat.get(pair) ?? 0) + 1);
  }
  for (const [id, mine] of turns) rows.get(id)!.average = threeDartAverage(mine);

  const list = [...rows.values()];
  const level = (a: Standing, b: Standing) =>
    b.won - a.won || b.legsFor - b.legsAgainst - (a.legsFor - a.legsAgainst) || b.legsFor - a.legsFor;
  list.sort((a, b) => level(a, b) || (b.average ?? 0) - (a.average ?? 0));
  // Who beat whom only settles a tie between two; round a circle of three it settles nothing.
  for (let i = 0; i < list.length - 1; ) {
    let end = i + 1;
    while (end < list.length && level(list[i], list[end]) === 0) end++;
    if (end - i === 2) {
      const [a, b] = [list[i].player.id, list[i + 1].player.id];
      if ((beat.get(`${b}>${a}`) ?? 0) > (beat.get(`${a}>${b}`) ?? 0)) [list[i], list[i + 1]] = [list[i + 1], list[i]];
    }
    i = end;
  }
  return list;
}

const leagueDone = (t: Tournament) => t.matches.every((m) => m.stage !== "league" || m.result);

/** The player in a slot, or null while the match that decides it is still to be played. */
export function playerIn(t: Tournament, slot: Slot): GamePlayer | null {
  if ("player" in slot) return t.players.find((p) => p.id === slot.player) ?? null;
  if ("rank" in slot) return leagueDone(t) ? (standings(t)[slot.rank]?.player ?? null) : null;
  const from = t.matches.find((m) => m.id === ("winnerOf" in slot ? slot.winnerOf : slot.loserOf));
  if (!from?.result) return null;
  return playerIn(t, from.slots["winnerOf" in slot ? from.result.winner : ((1 - from.result.winner) as 0 | 1)]);
}

const ordinal = (n: number) => `${n}${n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th"}`;

/** What to show for a slot nobody has reached yet. */
export function slotLabel(t: Tournament, slot: Slot): string {
  if ("player" in slot) return playerIn(t, slot)?.name ?? "";
  if ("rank" in slot) return `${ordinal(slot.rank + 1)} in the league`;
  const id = "winnerOf" in slot ? slot.winnerOf : slot.loserOf;
  const name = t.matches.find((m) => m.id === id)?.name ?? "";
  return `${"winnerOf" in slot ? "Winner" : "Loser"}, ${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

export const isReady = (t: Tournament, m: TournamentMatch) => !m.result && !!playerIn(t, m.slots[0]) && !!playerIn(t, m.slots[1]);

/** Matches that can be played now, in order, leaving out the one on the board. */
export const upNext = (t: Tournament) => t.matches.filter((m) => m.id !== t.activeId && isReady(t, m));

export function activeMatch(t: Tournament): TournamentMatch | null {
  return t.matches.find((m) => m.id === t.activeId) ?? null;
}

/** The match as the scorer, boards and stats know a game: players in throwing order. Null before both are known. */
export function asGame(t: Tournament, m: TournamentMatch): ActiveGame | null {
  const players = [playerIn(t, m.slots[seat(m, 0)]), playerIn(t, m.slots[seat(m, 1)])];
  if (!players[0] || !players[1]) return null;
  return {
    id: m.id,
    kind: "match",
    mode: m.game.mode,
    config: m.game.config,
    ranked: t.settings.ranked,
    players: players as GamePlayer[],
    darts: m.darts,
    startedAt: m.startedAt ?? t.createdAt,
  };
}

export function champion(t: Tournament): GamePlayer | null {
  if (!t.matches.every((m) => m.result)) return null;
  if (t.settings.format === "league") return standings(t)[0]?.player ?? null;
  const final = t.matches[t.matches.length - 1];
  return playerIn(t, final.slots[final.result!.winner]);
}

/* ------------------------------------------------------------- Changing */

export type OpResult = { ok: true; tournament: Tournament } | { ok: false; error: string };
export const CONFLICT = "Another device changed this match. Check the score.";
const no = (error: string): OpResult => ({ ok: false, error });
const identical = (a: Dart, b: Dart) => a.t === b.t && sameDart(a, b);

/** Whether a later match was already built on this one's result. */
function isBuiltOn(t: Tournament, m: TournamentMatch): boolean {
  return t.matches.some(
    (other) =>
      (other.startedAt || other.result) &&
      other.slots.some((s) => ("winnerOf" in s && s.winnerOf === m.id) || ("loserOf" in s && s.loserOf === m.id) || ("rank" in s && m.stage === "league")),
  );
}

/**
 * Applies one change. Safe to repeat: a message sent again after a lost answer comes back ok with the same tournament
 * object, which is how the caller knows nothing changed.
 */
export function applyOp(t: Tournament, op: TournamentOp, now = new Date()): OpResult {
  const m = t.matches.find((x) => x.id === op.matchId);
  if (!m) return no("That match isn't in this tournament.");
  const same: OpResult = { ok: true, tournament: t };
  const change = (patch: Partial<TournamentMatch>, activeId = t.activeId): OpResult => ({
    ok: true,
    tournament: { ...t, activeId, rev: t.rev + 1, matches: t.matches.map((x) => (x === m ? { ...m, ...patch } : x)) },
  });
  const active = t.activeId === m.id;

  switch (op.type) {
    case "start":
      if (active) return m.first === op.first ? same : no(CONFLICT);
      if (t.activeId) return no("Finish the match on the board first.");
      if (!isReady(t, m)) return no(m.result ? "That match has been played." : "That match is still waiting for its players.");
      return change({ first: op.first, startedAt: now.toISOString(), darts: [] }, m.id);
    case "throw": {
      if (op.seq < m.darts.length && identical(m.darts[op.seq], op.dart)) return same;
      if (!active || op.seq !== m.darts.length) return no(CONFLICT);
      if (!isValidDart(op.dart) || (op.dart.v && m.game.mode !== "x01")) return no("That isn't a dart on the board.");
      if (matchState(m).finished) return no("The match is over.");
      return change({ darts: [...m.darts, op.dart] });
    }
    case "undo":
      if (!active) return no(CONFLICT);
      if (op.seq === m.darts.length) return same;
      if (op.seq !== m.darts.length - 1) return no(CONFLICT);
      return change({ darts: m.darts.slice(0, -1) });
    case "confirm": {
      if (m.result) return m.result.walkover ? no(CONFLICT) : same;
      const { finished, winner } = matchState(m);
      if (!active || !finished || winner === null) return no("The match isn't over yet.");
      return change({ result: { winner: seat(m, winner), walkover: false } }, null);
    }
    case "walkover":
      if (m.result) return m.result.walkover && m.result.winner === op.winner ? same : no("That match already has a result.");
      if (!isReady(t, m)) return no("That match is still waiting for its players.");
      if (active && matchState(m).finished) return no("The match is over. Confirm the result instead.");
      return change({ result: { winner: op.winner, walkover: true }, darts: [], startedAt: null }, active ? null : t.activeId);
    case "reset":
      if (active) return change({ darts: [], startedAt: null }, null);
      if (!m.result) return same;
      if (!m.result.walkover) return no("A match that was played keeps its result.");
      if (isBuiltOn(t, m)) return no("A later match already counts on this result.");
      return change({ result: null });
  }
}
