import { type CSSProperties, useEffect, useRef, useState } from "react";
import { LegPips } from "@/app/play/boards";
import { SideAvatar, SideName } from "@/components/side";
import { dartLabel } from "@/lib/darts/board";
import { suggestCheckout } from "@/lib/darts/checkout";
import { type Turn, threeDartAverage } from "@/lib/darts/engine";
import type { StateMap } from "@/lib/darts/modes";
import { type X01Config, liveRemaining } from "@/lib/darts/modes/x01";
import { throwerOf } from "@/lib/darts/sides";
import { fmtAvg } from "@/lib/darts/stats";
import type { GamePlayer } from "@/lib/game-store";

/** The score as the room sees it: what's left, the darts of this visit, and the visits before it. */

/** Runs to a new number instead of jumping, so everyone sees the score move. */
function useRunning(value: number, ms = 650) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = from.current;
    if (start === value) return;
    const began = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const k = Math.min(1, Math.max(0, (now - began) / ms));
      from.current = Math.round(start + (value - start) * (1 - (1 - k) ** 3));
      setShown(from.current);
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [value, ms]);
  return shown;
}

const TONE = ["bg-ink/80 text-dim", "bg-chalk text-ink", "bg-double text-chalk", "bg-treble text-chalk"];
const box = "flex min-w-0 flex-1 items-center justify-center rounded-[calc(var(--u)*1.4)] font-display font-extrabold leading-none";

/** Three darts, as big as they fit. Darts still to come show the way out, if there is one. */
export function BigDarts({ turn, id, height = 11, route = null, waiting = false }: { turn: Turn | null; id: string; height?: number; route?: string[] | null; waiting?: boolean }) {
  const style = (label: string): CSSProperties => ({ height: `calc(var(--u) * ${height})`, fontSize: `calc(var(--u) * ${height * (label.length > 3 ? 0.38 : label.length > 2 ? 0.5 : 0.62)})` });
  const total = turn?.darts[0]?.v;
  if (total) {
    return (
      <div className="flex min-w-0 flex-1">
        <span key={id} className={`${box} tv-dart ${turn.bust ? "bg-double text-chalk" : "bg-chalk text-ink"}`} style={style("180")}>
          {turn.bust ? "Bust" : total.total}
        </span>
      </div>
    );
  }
  const thrown = turn?.darts.length ?? 0;
  return (
    <div className="flex min-w-0 flex-1 gap-[var(--u)]">
      {[0, 1, 2].map((i) => {
        const d = turn?.darts[i];
        if (d) {
          return (
            <span key={`${id}:${i}`} className={`${box} tv-dart ${TONE[d.m]}`} style={style(dartLabel(d))}>
              {dartLabel(d)}
            </span>
          );
        }
        const aim = waiting ? (route?.[i - thrown] ?? "") : "";
        return (
          <span
            key={i}
            className={`${box} border-[calc(var(--u)*0.4)] border-dashed ${aim ? "border-brass text-brass" : "border-wire"} ${waiting && i === thrown ? "tv-next" : ""}`}
            style={style(aim)}
          >
            {aim}
          </span>
        );
      })}
    </div>
  );
}

/** Visits already thrown, latest first, each with its three darts. */
export function History({ visits, x01 = true }: { visits: { turn: Turn; i: number }[]; x01?: boolean }) {
  return (
    <ol className="flex gap-[var(--u)]" aria-label="Previous visits">
      {visits.map(({ turn, i }, at) => {
        const labels = turn.darts.map(dartLabel).join("  ");
        return (
          <li
            key={i}
            className={`tv-history flex min-w-0 flex-1 flex-col items-center justify-center overflow-hidden rounded-[calc(var(--u)*1.2)] bg-ink/70 px-1 py-[calc(var(--u)*0.6)] font-display leading-none ${at ? "opacity-70" : ""}`}
          >
            {x01 && (
              <span className={`text-[calc(var(--u)*5)] font-extrabold ${turn.bust ? "text-double" : turn.checkout || turn.points >= 100 ? "text-brass" : ""}`}>{turn.bust ? "Bust" : turn.points}</span>
            )}
            {!turn.darts[0]?.v && <span className={`max-w-full truncate font-semibold whitespace-pre ${x01 ? "text-[calc(var(--u)*2.3)] text-chalk/75" : "text-[calc(var(--u)*3)]"}`}>{labels}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** A side's finished visits, latest first. */
export function visitsOf(state: { turns: Turn[]; open: number | null }, side: number) {
  return state.turns.flatMap((turn, i) => (turn.player === side && i !== state.open ? [{ turn, i }] : [])).reverse();
}

export function Scoreboard({ id, state, config, players }: { id: string; state: StateMap["x01"]; config: X01Config; players: GamePlayer[] }) {
  return (
    <div className="flex shrink-0 gap-[calc(var(--u)*1.6)] landscape:h-[calc(var(--u)*37)] portrait:flex-col">
      {players.map((p, side) => (
        <Side key={p.id} id={id} side={side} player={p} state={state} config={config} />
      ))}
    </div>
  );
}

/** What's one good dart away, for the side throwing now. */
export function decider(state: StateMap["x01"], config: X01Config): "Match dart" | "Set dart" | "Leg dart" | null {
  if (state.finished || config.out === "single") return null;
  const p = state.current;
  const thrown = state.open === null ? 0 : state.turns[state.open].darts.length;
  if (suggestCheckout(liveRemaining(state, p), 3 - thrown, config.out)?.length !== 1) return null;
  if (state.legsWon[p] + 1 < config.legs) return "Leg dart";
  return state.setsWon[p] + 1 >= config.sets ? "Match dart" : "Set dart";
}

function Side({ id, side, player: p, state, config }: { id: string; side: number; player: GamePlayer; state: StateMap["x01"]; config: X01Config }) {
  const active = state.current === side && !state.finished;
  const remaining = liveRemaining(state, side);
  const running = useRunning(remaining);
  const open = state.open !== null && state.turns[state.open].player === side ? state.turns[state.open] : null;
  const visits = visitsOf(state, side);
  // Between their own visits a side keeps its last darts up in full size.
  const last = active ? undefined : visits[0];
  const turn = open ?? last?.turn ?? null;
  const before = active ? visits : visits.slice(1);
  const route = active && config.out !== "single" ? suggestCheckout(remaining, 3 - (open?.darts.length ?? 0), config.out) : null;
  const call = active ? decider(state, config) : null;
  const averageOf = (turns: Turn[]) => fmtAvg(turns.length ? threeDartAverage(turns) : null);

  return (
    <section
      aria-label={p.name}
      aria-current={active ? "true" : undefined}
      className={`tv-side relative flex min-h-0 min-w-0 flex-col justify-between landscape:basis-0 portrait:shrink-0 gap-[var(--u)] overflow-hidden rounded-[calc(var(--u)*2.5)] p-[calc(var(--u)*2)] ${active ? "tv-up" : ""} ${active ? "bg-felt" : "bg-cabinet/90"}`}
      style={{ flexGrow: active ? 1.25 : 1, "--c": p.color } as CSSProperties}
    >
      <div className="flex items-center gap-[calc(var(--u)*1.4)]">
        <SideAvatar player={p} size={44} />
        <h2 className={`min-w-0 flex-1 truncate font-display text-[calc(var(--u)*5)] leading-[1.15] font-bold ${active ? "" : "text-chalk/75"}`}>
          <SideName player={p} state={state} side={side} active={active} />
        </h2>
        {call && <span className="shrink-0 animate-pulse rounded-full bg-brass px-[calc(var(--u)*2)] font-display text-[calc(var(--u)*3.4)] font-extrabold text-ink">{call}</span>}
        <span className="shrink-0 origin-right scale-125">
          <LegPips won={state.legsWon[side]} target={config.legs} sets={config.sets > 1 ? state.setsWon[side] : null} />
        </span>
      </div>

      <div className="flex min-h-0 items-center gap-[calc(var(--u)*2.5)]">
        <span aria-label={`${remaining} left`} className={`min-w-[2.1ch] text-center font-display leading-[0.8] font-extrabold tracking-tight tabular-nums transition-[font-size] duration-500 ${active ? "text-[calc(var(--u)*19)]" : "text-[calc(var(--u)*14)] text-chalk/85"} ${call ? "text-brass" : ""}`}>
          {running}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-[calc(var(--u)*1.2)]">
          <div className="flex items-center gap-[calc(var(--u)*1.4)]">
            <BigDarts turn={turn} id={`${id}:${open ? state.open : (last?.i ?? "next")}`} route={route?.map(dartLabel)} waiting={active} />
            {turn && !turn.darts[0]?.v && (
              <span className={`min-w-[1.6ch] text-right font-display text-[calc(var(--u)*8)] leading-none font-extrabold ${turn.bust ? "text-double" : "text-brass"}`}>{turn.bust ? "Bust" : turn.points}</span>
            )}
          </div>
          <History visits={before.slice(0, 3)} />
        </div>
      </div>

      <div className="flex items-center gap-[calc(var(--u)*2)] text-[calc(var(--u)*2.4)] leading-none">
        {/* A race to nothing: the shorter bar is winning. */}
        <span aria-hidden className="h-[calc(var(--u)*1.4)] flex-1 overflow-hidden rounded-full bg-ink/70">
          <span className="block h-full rounded-full transition-[width] duration-700 ease-out" style={{ width: `${(remaining / config.startScore) * 100}%`, background: p.color }} />
        </span>
        <span className="flex shrink-0 gap-[calc(var(--u)*1.6)] text-dim">
          {(p.members ?? [p]).map((m) => (
            <span key={m.id}>
              {p.members ? m.name.split(" ")[0] : "Average"}{" "}
              <span className="font-display text-[calc(var(--u)*3)] font-bold text-chalk">
                {averageOf(state.turns.filter((t, i) => t.player === side && throwerOf(p, state, side, i).id === m.id))}
              </span>
            </span>
          ))}
        </span>
      </div>
    </section>
  );
}
