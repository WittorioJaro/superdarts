import "server-only";
import type { ActiveGame } from "../game-store";
import type { TournamentSettings, TournamentSummary } from "./types";

/** The app's side of the tournament server's API. The server runs apart from the app; see tournament-server/README.md. */

export const tournamentsOn = () => !!process.env.TOURNAMENT_URL && !!process.env.TOURNAMENT_SECRET;

/** Where devices connect: the same address, over WebSocket. */
export function tournamentSocketUrl(): string | null {
  return tournamentsOn() ? `${process.env.TOURNAMENT_URL!.replace(/^http/, "ws").replace(/\/+$/, "")}/ws` : null;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; retry: boolean; error: string };

async function call<T>(path: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  if (!tournamentsOn()) return { ok: false, retry: false, error: "Tournaments aren't set up on this server." };
  try {
    const res = await fetch(`${process.env.TOURNAMENT_URL!.replace(/\/+$/, "")}${path}`, {
      ...init,
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", ...init.headers, Authorization: `Bearer ${process.env.TOURNAMENT_SECRET}` },
    });
    const body = (await res.json()) as T & { error?: string };
    if (res.ok) return { ok: true, data: body };
    return { ok: false, retry: res.status >= 500, error: body.error ?? "The tournament server refused that." };
  } catch {
    // Off, unreachable, or the tunnel answering with its own error page.
    return { ok: false, retry: true, error: "Can't reach the tournament server. Check that it's running." };
  }
}

type NewTournament = { ownerId: string; name: string; players: ActiveGame["players"]; settings: TournamentSettings };

export const listTournaments = (ownerId: string) => call<TournamentSummary[]>(`/tournaments?owner=${encodeURIComponent(ownerId)}`);
export const postTournament = (t: NewTournament) => call<TournamentSummary>("/tournaments", { method: "POST", body: JSON.stringify(t) });
export const removeTournament = (id: string, ownerId: string) =>
  call<object>(`/tournaments/${encodeURIComponent(id)}?owner=${encodeURIComponent(ownerId)}`, { method: "DELETE" });

const matchPath = (id: string, matchId: string) => `/tournaments/${encodeURIComponent(id)}/matches/${encodeURIComponent(matchId)}`;
export const finishedMatch = (id: string, matchId: string, key: string) =>
  call<{ ownerId: string; game: ActiveGame; saved: boolean }>(matchPath(id, matchId), { headers: { "X-Tournament-Key": key } });
export const markMatchSaved = (id: string, matchId: string, key: string) =>
  call<object>(matchPath(id, matchId), { method: "POST", headers: { "X-Tournament-Key": key } });
