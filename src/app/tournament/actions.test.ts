import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentPlayer } from "@/lib/auth";
import { persistGame } from "@/lib/persist-game";
import { revalidateGameData } from "@/lib/revalidate-data";
import { finishedMatch, markMatchSaved, postTournament, removeTournament } from "@/lib/tournament/server-api";
import { createTournament, deleteTournament, saveTournamentMatch } from "./actions";

const { PEOPLE } = vi.hoisted(() => ({
  PEOPLE: [1, 2, 3, 4].map((n) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name: `P${n} Surname`, color: "#fff", avatarUrl: null })),
}));
vi.mock("@/db", () => ({ db: { select: () => ({ from: () => ({ where: async () => PEOPLE }) }) } }));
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

describe("a tournament in pairs", () => {
  const settings = { format: "knockout", ranked: true, twice: false, qualifiers: 2, finalLength: null, thirdPlace: false, game: { mode: "x01", config: { startScore: 501, out: "double", legs: 2, sets: 1 } } } as const;
  const pairs = { name: "Friday", playerIds: PEOPLE.map((p) => p.id), settings, draw: false, pairs: "picked" } as const;
  beforeEach(() => {
    vi.mocked(getCurrentPlayer).mockResolvedValue({ id: HOST } as never);
    vi.mocked(removeTournament).mockResolvedValue({ ok: true, data: {} });
  });

  it("puts partners together as picked, unranked", async () => {
    vi.mocked(postTournament).mockResolvedValue({ ok: true, data: { id: "t", pairs: true } as never });
    expect(await createTournament(pairs)).toMatchObject({ ok: true });
    const sent = vi.mocked(postTournament).mock.calls[0][0];
    expect(sent.players.map((p) => [p.name, p.members?.map((m) => m.id)])).toEqual([
      ["P1 & P2", [PEOPLE[0].id, PEOPLE[1].id]],
      ["P3 & P4", [PEOPLE[2].id, PEOPLE[3].id]],
    ]);
    expect(sent.settings.ranked).toBe(false);
  });

  it("backs out when the tournament server doesn't know about pairs yet", async () => {
    vi.mocked(postTournament).mockResolvedValue({ ok: true, data: { id: "t" } as never });
    expect(await createTournament(pairs)).toMatchObject({ ok: false, error: expect.stringContaining("too old") });
    expect(removeTournament).toHaveBeenCalledWith("t", HOST);
  });

  it("needs everyone to have a partner", async () => {
    expect(await createTournament({ ...pairs, playerIds: pairs.playerIds.slice(0, 3) })).toMatchObject({ ok: false });
    expect(postTournament).not.toHaveBeenCalled();
  });
});
