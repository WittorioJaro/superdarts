import { useEffect, useRef, useState } from "react";
import { hush, say, useCallerSettings, warmCaller } from "@/lib/caller";
import { GOOD_DARTS, callsFor } from "@/lib/caller-calls";
import type { GameEvent } from "@/lib/darts/engine";
import { throwerOf } from "@/lib/darts/sides";
import type { ActiveGame } from "@/lib/game-store";
import type { MatchState } from "@/lib/tournament/engine";

export type Live = { game: ActiveGame; state: MatchState } | null;
const callsOf = ({ game, state }: NonNullable<Live>) => callsFor(game.mode, state as never, game.config as never);

/** Calls the match on the board as its darts come in. Only new darts: a screen opened mid-match stays quiet until the next visit. */
export function useCaller(live: Live, on: boolean) {
  const heard = useRef<{ id: string; darts: number } | null>(null);
  const id = live?.game.id;
  const darts = live?.game.darts.length ?? 0;
  useEffect(() => {
    const last = heard.current;
    heard.current = live && { id: live.game.id, darts };
    if (!live || !on) return;
    if (last?.id !== id) {
      if (darts === 0) say(["game-on"]);
    } else if (darts > last!.darts) say(callsOf(live));
    else if (darts < last!.darts) hush();
    // The match itself is a new object on every message; only its darts are worth a call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, darts, on]);

  const calling = useCallerSettings().on && on;
  useEffect(() => {
    if (!calling) return;
    const stop = warmCaller();
    return () => {
      stop();
      hush();
    };
  }, [calling]);
}

/** The big "180", "Bust" or good darts show for the dart that just landed, and never for one taken back. */
export function useMoment(live: Live): { key: string; event: GameEvent | null; goodDarts: string | null } | null {
  const id = live?.game.id ?? "";
  const darts = live?.game.darts.length ?? 0;
  const [seen, setSeen] = useState({ id, darts, fresh: false });
  if (seen.id !== id || seen.darts !== darts) setSeen({ id, darts, fresh: seen.id === id && darts > seen.darts });
  if (!live || !seen.fresh) return null;
  const ev = live.state.event;
  const thrower = live.state.turns.at(-1)?.player;
  return {
    key: `${id}:${darts}`,
    event: ev && ev.type !== "hit" && ev.type !== "match" ? ev : null,
    goodDarts: thrower !== undefined && callsOf(live).includes(GOOD_DARTS) ? throwerOf(live.game.players[thrower], live.state, thrower, live.state.turns.length - 1).name : null,
  };
}
