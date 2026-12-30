import { useEffect, useState } from "react";
import { threeDartAverage } from "@/lib/darts/engine";
import { gameDetail, gameTitle } from "@/lib/darts/labels";
import { throwerOf } from "@/lib/darts/sides";
import { fmtAvg } from "@/lib/darts/stats";
import { activeMatch, playerIn, standings, upNext } from "@/lib/tournament/engine";
import type { Tournament } from "@/lib/tournament/types";
import type { Live } from "../use-live-match";

const EVERY_MS = 7000;

/** Something to read between darts, one line at a time. */
export function Facts({ t, live }: { t: Tournament; live: Live }) {
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTurn((n) => n + 1), EVERY_MS);
    return () => clearInterval(timer);
  }, []);
  const facts = factsFor(t, live);
  if (!facts.length) return null;
  const at = turn % facts.length;
  const { label, text } = facts[at];
  return (
    <p key={`${turn}:${label}`} className={`tv-fact flex min-w-0 items-baseline gap-[calc(var(--u)*1.4)]`}>
      <span className="shrink-0 font-semibold text-brass">{label}</span>
      <span className="truncate">{text}</span>
    </p>
  );
}

export function factsFor(t: Tournament, live: Live): { label: string; text: string }[] {
  const facts: { label: string; text: string }[] = [];
  const add = (label: string, text: string) => facts.push({ label, text });
  const next = upNext(t)[0];
  if (next && activeMatch(t)) add("Up next", next.slots.map((s) => playerIn(t, s)?.name).join(" v "));
  if (live?.game.mode === "x01") {
    const { state, game } = live;
    const visits = state.turns.flatMap((turn, i) => (i === state.open || turn.bust ? [] : [{ points: turn.points, name: throwerOf(game.players[turn.player], state, turn.player, i).name }]));
    const best = visits.reduce<(typeof visits)[number] | null>((a, b) => (b.points > (a?.points ?? 0) ? b : a), null);
    if (best) add("Best visit so far", `${best.points} by ${best.name}`);
    const tons = visits.filter((v) => v.points >= 100).length;
    if (tons) add("Visits of 100 or more", String(tons));
    const averages = game.players.map((p, side) => ({ p, avg: threeDartAverage(state.turns, side) })).sort((a, b) => b.avg - a.avg);
    if (averages.every((a) => a.avg > 0)) add("Averages", averages.map((a) => `${a.p.name} ${fmtAvg(a.avg)}`).join(", "));
  }
  const m = activeMatch(t);
  if (m) add(gameTitle(m.game.mode, m.game.config as never), gameDetail(m.game.mode, m.game.config as never));
  if (t.matches.some((x) => x.stage === "league")) {
    const top = standings(t)[0];
    if (top?.won) add("Top of the table", `${top.player.name}, ${top.won} won of ${top.played}`);
  }
  const done = t.matches.filter((x) => x.result).length;
  if (done) add("Matches played", `${done} of ${t.matches.length}`);
  return facts;
}
