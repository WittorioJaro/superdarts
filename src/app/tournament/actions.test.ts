import { beforeEach, expect, it, vi } from "vitest";
import { getCurrentPlayer } from "@/lib/auth";
import { persistGame } from "@/lib/persist-game";
import { revalidateGameData } from "@/lib/revalidate-data";
import { finishedMatch, markMatchSaved, removeTournament } from "@/lib/tournament/server-api";
import { deleteTournament, saveTournamentMatch } from "./actions";

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/auth", () => ({ getCurrentPlayer: vi.fn() }));
vi.mock("@/lib/persist-game", () => ({ persistGame: vi.fn() }));
vi.mock("@/lib/revalidate-data", () => ({ revalidateGameData: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/tournament/server-api", () => ({ finishedMatch: vi.fn(), markMatchSaved: vi.fn(), postTournament: vi.fn(), removeTournament: vi.fn() }));

const HOST = "00000000-0000-4000-8000-000000000001";
const input = { id: "abc_-1", key: "key_-1", matchId: "00000000-0000-4000-8000-000000000010" };
const game = { id: input.matchId, kind: "match" as const, mode: "x01" as const, config: { startScore: 101, out: "single", legs: 1, sets: 1 }, ranked: false, players: [{ id: HOST, name: "A", color: "#fff" }], darts: [], startedAt: "2026-12-26T12:00:00.000Z" };
const finished = (saved: boolean) => vi.mocked(finishedMatch).mockResolvedValue({ ok: true, data: { ownerId: HOST, game: game as never, saved } });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(persistGame).mockResolvedValue({ ok: true });
  vi.mocked(markMatchSaved).mockResolvedValue({ ok: true, data: {} });
});

it("saves the server's copy of the match for the host, without a sign-in, then marks it", async () => {
  finished(false);
  expect(await saveTournamentMatch(input)).toEqual({ ok: true });
  expect(persistGame).toHaveBeenCalledWith(expect.objectContaining({ id: input.matchId, playerIds: [HOST] }), HOST);
  expect(markMatchSaved).toHaveBeenCalledWith(input.id, input.matchId, input.key);
  expect(getCurrentPlayer).not.toHaveBeenCalled();
});

it("does no work for a match that's already saved", async () => {
  finished(true);
  expect(await saveTournamentMatch(input)).toEqual({ ok: true });
  expect(persistGame).not.toHaveBeenCalled();
  expect(revalidateGameData).not.toHaveBeenCalled();
});

it("gives up at once on a link that can't be right, rather than retrying for ever", async () => {
  for (const bad of [{ key: "ключ" }, { key: "" }, { id: "../x" }, { matchId: "1" }]) {
    expect(await saveTournamentMatch({ ...input, ...bad })).toMatchObject({ ok: false, retry: false });
  }
  expect(finishedMatch).not.toHaveBeenCalled();
});

it("doesn't mark a match that couldn't be stored, or store one the server refused", async () => {
  finished(false);
  vi.mocked(persistGame).mockResolvedValue({ ok: false, retry: true, error: "Busy." });
  expect(await saveTournamentMatch(input)).toMatchObject({ ok: false, retry: true });
  expect(markMatchSaved).not.toHaveBeenCalled();
  vi.mocked(persistGame).mockClear();
  vi.mocked(finishedMatch).mockResolvedValue({ ok: false, retry: false, error: "Not allowed." });
  expect(await saveTournamentMatch(input)).toMatchObject({ ok: false, error: "Not allowed." });
  expect(persistGame).not.toHaveBeenCalled();
});

it("deletes only as the signed-in player", async () => {
  vi.mocked(getCurrentPlayer).mockResolvedValue({ id: HOST } as never);
  vi.mocked(removeTournament).mockResolvedValue({ ok: true, data: {} });
  expect(await deleteTournament("../x")).toMatchObject({ ok: false });
  expect(removeTournament).not.toHaveBeenCalled();
  expect(await deleteTournament(input.id)).toEqual({ ok: true });
  expect(removeTournament).toHaveBeenCalledWith(input.id, HOST);
});
