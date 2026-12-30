"use server";

import { randomInt, randomUUID } from "node:crypto";
import { and, inArray, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { players } from "@/db/schema";
import { getCurrentPlayer } from "@/lib/auth";
import { pairName } from "@/lib/darts/sides";
import type { GamePlayer } from "@/lib/game-store";
import { persistGame, type SaveResult } from "@/lib/persist-game";
import { revalidateGameData } from "@/lib/revalidate-data";
import { nameSchema, playerIdsSchema, settingsSchema, tokenSchema } from "@/lib/tournament/schemas";
import { finishedMatch, markMatchSaved, postTournament, removeTournament } from "@/lib/tournament/server-api";
import type { TournamentSettings, TournamentSummary } from "@/lib/tournament/types";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const createInput = z.object({ name: nameSchema, playerIds: playerIdsSchema, settings: settingsSchema, draw: z.boolean(), pairs: z.enum(["random", "picked"]).nullable() });

function shuffle<T>(list: T[]) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
}

export async function createTournament(input: {
  name: string;
  playerIds: string[];
  settings: TournamentSettings;
  /** Mix the players rather than seeding them in the order they were picked. */
  draw: boolean;
  /** Play in pairs: drawn at random, or first with second, third with fourth and so on. */
  pairs: "random" | "picked" | null;
}): Promise<Result<{ tournament: TournamentSummary }>> {
  const me = await getCurrentPlayer();
  const parsed = createInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Give it a name and pick at least two players." };
  const { name, playerIds, settings, draw, pairs } = parsed.data;
  if (pairs && (playerIds.length % 2 || playerIds.length < 4)) return { ok: false, error: "Pairs need an even number of players, at least four." };
  const found = await db
    .select({ id: players.id, name: players.name, color: players.color, avatarUrl: players.avatarUrl })
    .from(players)
    .where(and(inArray(players.id, playerIds), isNull(players.bot)));
  if (found.length !== playerIds.length) return { ok: false, error: "A player no longer exists. Reload and pick again." };
  const byId = new Map(found.map((p) => [p.id, p]));
  const people = playerIds.map((id) => byId.get(id)!);
  if (pairs === "random") shuffle(people);
  const sides: GamePlayer[] = pairs
    ? Array.from({ length: people.length / 2 }, (_, i) => {
        const members = people.slice(i * 2, i * 2 + 2);
        return { id: randomUUID(), name: pairName(members), color: members[0].color, members };
      })
    : people;
  if (draw) shuffle(sides);
  const res = await postTournament({ ownerId: me.id, name, players: sides, settings: pairs ? { ...settings, ranked: false } : settings });
  if (!res.ok) return res;
  if (pairs && !res.data.pairs) {
    // An older tournament server drops the partners without a word.
    await removeTournament(res.data.id, me.id);
    return { ok: false, error: "The tournament server is too old for pairs. Update it and try again." };
  }
  revalidatePath("/tournament");
  return { ok: true, tournament: res.data };
}

export async function deleteTournament(id: string): Promise<Result> {
  const me = await getCurrentPlayer();
  const parsed = tokenSchema.safeParse(id);
  if (!parsed.success) return { ok: false, error: "That tournament doesn't exist any more." };
  const res = await removeTournament(parsed.data, me.id);
  if (!res.ok) return res;
  revalidatePath("/tournament");
  return { ok: true };
}

const saveInput = z.object({ id: tokenSchema, key: tokenSchema, matchId: z.uuid() });

/**
 * Puts a finished match in the players' stats. The scoring iPad may not be signed in: its key proves it's the scorer,
 * and the darts come from the tournament server, never from the device asking.
 */
export async function saveTournamentMatch(input: { id: string; key: string; matchId: string }): Promise<SaveResult> {
  const parsed = saveInput.safeParse(input);
  if (!parsed.success) return { ok: false, retry: false, error: "Malformed match." };
  const { id, key, matchId } = parsed.data;
  const res = await finishedMatch(id, matchId, key);
  if (!res.ok) return res;
  const { game, ownerId, saved: already } = res.data;
  if (already) return { ok: true };
  const saved = await persistGame(
    { id: game.id, kind: "match", mode: game.mode, config: game.config, ranked: game.ranked, playerIds: game.players.map((p) => p.id), darts: game.darts, startedAt: game.startedAt },
    ownerId,
  );
  if (!saved.ok) return saved;
  revalidateGameData();
  const marked = await markMatchSaved(id, matchId, key);
  // Saved already; asking again just marks it.
  return marked.ok ? { ok: true } : marked;
}
