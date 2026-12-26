"use server";

import { randomInt } from "node:crypto";
import { and, inArray, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { players } from "@/db/schema";
import { getCurrentPlayer } from "@/lib/auth";
import { persistGame, type SaveResult } from "@/lib/persist-game";
import { revalidateGameData } from "@/lib/revalidate-data";
import { nameSchema, playerIdsSchema, settingsSchema, tokenSchema } from "@/lib/tournament/schemas";
import { finishedMatch, markMatchSaved, postTournament, removeTournament } from "@/lib/tournament/server-api";
import type { TournamentSettings, TournamentSummary } from "@/lib/tournament/types";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const createInput = z.object({ name: nameSchema, playerIds: playerIdsSchema, settings: settingsSchema, draw: z.boolean() });

export async function createTournament(input: {
  name: string;
  playerIds: string[];
  settings: TournamentSettings;
  /** Mix the players rather than seeding them in the order they were picked. */
  draw: boolean;
}): Promise<Result<{ tournament: TournamentSummary }>> {
  const me = await getCurrentPlayer();
  const parsed = createInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Give it a name and pick at least two players." };
  const { name, playerIds, settings, draw } = parsed.data;
  const found = await db
    .select({ id: players.id, name: players.name, color: players.color, avatarUrl: players.avatarUrl })
    .from(players)
    .where(and(inArray(players.id, playerIds), isNull(players.bot)));
  if (found.length !== playerIds.length) return { ok: false, error: "A player no longer exists. Reload and pick again." };
  const order = [...playerIds];
  if (draw) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  const byId = new Map(found.map((p) => [p.id, p]));
  const res = await postTournament({ ownerId: me.id, name, players: order.map((id) => byId.get(id)!), settings });
  if (!res.ok) return res;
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
