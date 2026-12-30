import type { GamePlayer } from "../game-store";
import type { BaseState } from "./engine";

/** A side is one player, or a pair that shares a score. */

/** What to call a side where there's little room. A pair keeps both names. */
export const shortName = (p: Pick<GamePlayer, "name" | "members">) => (p.members ? p.name : p.name.split(" ")[0]);

export const pairName = (members: Pick<GamePlayer, "name">[]) => members.map((m) => m.name.split(" ")[0]).join(" & ");

/**
 * Who threw a visit, or who's up next for a side when no visit is given. Partners take turns visit by visit, right
 * through the match, so nobody has to remember anything beyond who threw last.
 */
export function throwerOf(p: GamePlayer, state: Pick<BaseState, "turns" | "open">, side: number, visit = state.open ?? state.turns.length): GamePlayer {
  if (!p.members?.length) return p;
  let before = 0;
  for (let i = 0; i < visit; i++) if (state.turns[i].player === side) before++;
  return p.members[before % p.members.length];
}
