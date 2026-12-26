"use client";

import type { ReactNode } from "react";
import { Avatar } from "@/components/ui";
import { fmtAvg } from "@/lib/darts/stats";
import { playerIn, scoreBySlot, slotLabel, standings } from "@/lib/tournament/engine";
import type { Slot, Tournament, TournamentMatch } from "@/lib/tournament/types";

/** The table and the ladder, on the scoring screen and the TV. */

export function LeagueTable({ t, big = false }: { t: Tournament; big?: boolean }) {
  const rows = standings(t);
  const through = t.settings.format === "league_knockout" ? Math.min(t.settings.qualifiers, rows.length) : 0;
  const x01 = t.settings.game.mode === "x01";
  const cell = big ? "px-4 py-2 text-[clamp(1.1rem,2.6vh,2rem)]" : "px-3 py-2 text-lg";
  const head = `${big ? "px-4 py-2 text-lg" : "px-3 py-2 text-sm"} font-medium text-dim`;
  return (
    <div className="overflow-x-auto rounded-3xl bg-cabinet">
      <table className="w-full text-right font-display font-semibold">
        <thead>
          <tr className="border-b border-wire">
            <th className={`${head} text-left`} colSpan={2}>
              Player
            </th>
            <th className={head}>Played</th>
            <th className={head}>Won</th>
            <th className={head}>Legs</th>
            {x01 && <th className={head}>Avg</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.player.id} className={`border-b last:border-0 ${i === through - 1 ? "border-brass" : "border-wire/60"}`}>
              <td className={`${cell} w-0 text-dim`}>{i + 1}</td>
              <td className={`${cell} text-left font-sans`}>
                <span className="flex items-center gap-3">
                  <Avatar name={r.player.name} color={r.player.color} url={r.player.avatarUrl} size={big ? 36 : 28} />
                  <span className="truncate">{r.player.name}</span>
                </span>
              </td>
              <td className={`${cell} text-dim`}>{r.played}</td>
              <td className={`${cell} text-brass`}>{r.won}</td>
              <td className={cell}>
                {r.legsFor}–{r.legsAgainst}
              </td>
              {x01 && <td className={`${cell} text-dim`}>{r.average === null ? "–" : fmtAvg(r.average)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Side({ t, slot, tone = "" }: { t: Tournament; slot: Slot; tone?: string }) {
  const p = playerIn(t, slot);
  return (
    <span className={`flex min-w-0 items-center gap-2 ${tone}`}>
      {p && <span aria-hidden className="h-3 w-3 shrink-0 rounded-full" style={{ background: p.color }} />}
      <span className={`truncate ${p ? "font-semibold" : "text-dim"}`}>{p?.name ?? slotLabel(t, slot)}</span>
    </span>
  );
}

/** One match as two lines, a player and their score on each. */
export function MatchCard({ t, m, big = false, children }: { t: Tournament; m: TournamentMatch; big?: boolean; children?: ReactNode }) {
  const live = t.activeId === m.id;
  const score = m.result || live ? scoreBySlot(m) : null;
  return (
    <div className={`flex flex-col gap-1 rounded-2xl p-3 ${live ? "bg-felt ring-2 ring-brass" : "bg-cabinet"}`}>
      <span className={`flex justify-between gap-2 text-dim ${big ? "text-lg" : "text-sm"}`}>
        <span>{m.name}</span>
        <span className={live ? "font-semibold text-brass" : ""}>{live ? "On the board" : m.result?.walkover ? "Walkover" : ""}</span>
      </span>
      {([0, 1] as const).map((slot) => (
        <span key={slot} className={`flex items-center justify-between gap-3 ${big ? "text-[clamp(1.1rem,2.8vh,2rem)]" : "text-lg"}`}>
          <Side t={t} slot={m.slots[slot]} tone={m.result && m.result.winner !== slot ? "opacity-50" : ""} />
          {score && <span className={`font-display ${big ? "text-4xl" : "text-2xl"} leading-none font-bold ${m.result?.winner === slot ? "text-brass" : ""}`}>{score[slot]}</span>}
        </span>
      ))}
      {children}
    </div>
  );
}

/** The ladder, a column for each round. */
export function Ladder({ t, big = false, action }: { t: Tournament; big?: boolean; action?: (m: TournamentMatch) => ReactNode }) {
  const rounds: TournamentMatch[][] = [];
  for (const m of t.matches) if (m.stage === "knockout") (rounds[m.round] ??= []).push(m);
  return (
    <div className={`flex min-h-0 gap-4 overflow-x-auto p-0.5 ${big ? "h-full" : ""}`}>
      {rounds.map((ms, i) => (
        <div key={i} className="flex min-w-56 flex-1 flex-col justify-around gap-3">
          {ms.map((m) => (
            <MatchCard key={m.id} t={t} m={m} big={big}>
              {action?.(m)}
            </MatchCard>
          ))}
        </div>
      ))}
    </div>
  );
}
