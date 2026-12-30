"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import type { TournamentSummary } from "@/lib/tournament/types";
import { deleteTournament } from "./actions";
import { FORMAT_LABEL, scorerPath } from "./format";

/** The host's tournaments, newest first. Opening one puts this device on scoring. */
export function TournamentList({ tournaments }: { tournaments: TournamentSummary[] }) {
  const [busy, startBusy] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (tournaments.length === 0) return null;

  function remove(t: TournamentSummary) {
    if (!window.confirm(`Delete ${t.name}? Matches already saved stay in everyone's stats.`)) return;
    startBusy(async () => {
      const res = await deleteTournament(t.id).catch(() => ({ ok: false as const, error: "Couldn't reach the server. Try again." }));
      setError(res.ok ? null : res.error);
    });
  }

  return (
    <section aria-labelledby="yours" className="flex flex-col gap-3">
      <h2 id="yours" className="font-display text-2xl font-bold">
        Your tournaments
      </h2>
      <ul className="flex flex-col gap-2">
        {tournaments.map((t) => (
          <li key={t.id} className="flex items-center gap-2 rounded-2xl bg-cabinet pr-2">
            <Link href={scorerPath(t)} prefetch={false} className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-4 rounded-2xl p-4 hover:bg-felt">
              <span className="truncate text-xl font-semibold">{t.name}</span>
              <span className="text-dim">
                {FORMAT_LABEL[t.format]}, {t.players} {t.pairs ? "pairs" : "players"}
              </span>
              <span className={`ml-auto font-display text-xl font-semibold ${t.champion ? "text-brass" : ""}`}>
                {t.champion ? `${t.champion} won` : `${t.played} of ${t.matches} played`}
              </span>
            </Link>
            <button type="button" disabled={busy} onClick={() => remove(t)} aria-label={`Delete ${t.name}`} className="h-12 shrink-0 rounded-xl px-3 text-dim hover:text-double">
              Delete
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="text-double">{error}</p>}
    </section>
  );
}
