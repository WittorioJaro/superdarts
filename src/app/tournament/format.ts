import type { TournamentFormat, TournamentSummary } from "@/lib/tournament/types";

export const FORMAT_LABEL: Record<TournamentFormat, string> = {
  league: "Everyone vs everyone",
  knockout: "Ladder",
  league_knockout: "League, then ladder",
};

/** The key goes after the #, which browsers never send anywhere, so it stays out of every server's logs. */
export const scorerPath = (t: Pick<TournamentSummary, "id" | "key">) => `/live/${t.id}/score#${t.key}`;
