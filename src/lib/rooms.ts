import "server-only";
import { and, asc, count, desc, eq, inArray, ne, not, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { games, players, roomDarts, roomPlayers, rooms } from "@/db/schema";
import type { Dart } from "./darts/board";
import type { GameTransaction } from "./persist-game";
import { listCutoff, listedStatus } from "./room-list";
import type { RoomSettings, RoomSnapshot, RoomSummary } from "./rooms-types";

export function settingsOf(room: typeof rooms.$inferSelect): RoomSettings {
  return { mode: room.mode, config: room.config, ranked: room.ranked } as RoomSettings;
}

/** The room lock also makes the players, game id, saved flag and dart list one consistent snapshot.
 * Supplying lockedRoom reuses the row already locked by the caller's transaction. */
export async function getRoomSnapshot(roomId: string, transaction?: GameTransaction, lockedRoom?: typeof rooms.$inferSelect): Promise<RoomSnapshot | null> {
  if (!transaction) return db.transaction((tx) => getRoomSnapshot(roomId, tx));
  const room = lockedRoom ?? (await transaction.select().from(rooms).where(eq(rooms.id, roomId)).for("share"))[0];
  if (!room) return null;
  const members = await transaction.select({ id: players.id, name: players.name, color: players.color,
    avatarUrl: players.avatarUrl, position: roomPlayers.position }).from(roomPlayers)
    .innerJoin(players, eq(players.id, roomPlayers.playerId)).where(eq(roomPlayers.roomId, roomId)).orderBy(asc(roomPlayers.position));
  let game: RoomSnapshot["game"] = null;
  if (room.gameId && room.gameStartedAt) {
    const darts = await transaction.select({ dart: roomDarts.dart }).from(roomDarts)
      .where(and(eq(roomDarts.roomId, roomId), eq(roomDarts.gameId, room.gameId))).orderBy(asc(roomDarts.seq));
    const [saved] = await transaction.select({ id: games.id }).from(games).where(eq(games.id, room.gameId));
    game = { id: room.gameId, startedAt: room.gameStartedAt.toISOString(), darts: darts.map((d) => d.dart), saved: !!saved };
  }
  return { id: room.id, code: room.code, hostId: room.hostId, status: room.status, settings: settingsOf(room), players: members, game };
}

export async function getRoomByCode(code: string): Promise<{ snapshot: RoomSnapshot } | null> {
  const [room] = await db.select({ id: rooms.id }).from(rooms).where(eq(rooms.code, code.trim().toUpperCase())).limit(1);
  if (!room) return null;
  const snapshot = await getRoomSnapshot(room.id);
  return snapshot ? { snapshot } : null;
}

/** Enough to find the 10 rooms worth listing past any abandoned ones, which cost darts to check. */
const LIST_CANDIDATES = 50;
const LISTED = 10;

/** The rooms worth going back to: open lobbies, games on, and finished games. Abandoned rooms drop off. */
export async function myRooms(meId: string, now = new Date()): Promise<RoomSummary[]> {
  const lastActiveAt = sql`greatest(${rooms.updatedAt}, (select max(${roomDarts.createdAt}) from ${roomDarts}
    where ${roomDarts.roomId} = ${rooms.id} and ${roomDarts.gameId} = ${rooms.gameId}))`.mapWith(rooms.updatedAt);
  const saved = sql`exists (select 1 from ${games} where ${games.id} = ${rooms.gameId})`.mapWith(Boolean);
  const candidates = await db.select({ room: rooms, lastActiveAt, saved }).from(rooms)
    .innerJoin(roomPlayers, eq(roomPlayers.roomId, rooms.id))
    .where(and(eq(roomPlayers.playerId, meId), ne(rooms.status, "closed"),
      // Old rooms only matter if they might hold a finished game that was never saved.
      or(sql`${lastActiveAt} > ${listCutoff(now).toISOString()}::timestamptz`, and(eq(rooms.status, "playing"), not(saved)))))
    .orderBy(desc(lastActiveAt)).limit(LIST_CANDIDATES);
  if (!candidates.length) return [];
  const ids = candidates.map(({ room }) => room.id);
  const [counts, unsaved] = await Promise.all([
    db.select({ roomId: roomPlayers.roomId, n: count() }).from(roomPlayers).where(inArray(roomPlayers.roomId, ids)).groupBy(roomPlayers.roomId),
    gameDarts(candidates.filter((c) => c.room.status === "playing" && !c.saved).map(({ room }) => room)),
  ]);
  const listed = candidates.flatMap(({ room, lastActiveAt, saved }) => {
    const status = listedStatus({ status: room.status, settings: settingsOf(room), lastActiveAt,
      playerCount: counts.find((c) => c.roomId === room.id)?.n ?? 0,
      game: room.gameId ? { saved, darts: unsaved.get(room.id) ?? null } : null }, now);
    return status ? [{ room, status, lastActiveAt }] : [];
  }).slice(0, LISTED);
  if (!listed.length) return [];
  const members = await db.select({ roomId: roomPlayers.roomId, id: players.id, name: players.name, color: players.color, avatarUrl: players.avatarUrl })
    .from(roomPlayers).innerJoin(players, eq(players.id, roomPlayers.playerId))
    .where(inArray(roomPlayers.roomId, listed.map(({ room }) => room.id))).orderBy(asc(roomPlayers.position));
  return listed.map(({ room, status, lastActiveAt }) => ({ code: room.code, status, settings: settingsOf(room), hostId: room.hostId,
    lastActiveAt: lastActiveAt.toISOString(), players: members.filter((p) => p.roomId === room.id)
      .map(({ id, name, color, avatarUrl }) => ({ id, name, color, avatarUrl })) }));
}

/** The current game's darts for each room, by room id. */
async function gameDarts(list: (typeof rooms.$inferSelect)[]): Promise<Map<string, Dart[]>> {
  const byRoom = new Map<string, Dart[]>(list.map((room) => [room.id, []]));
  const current = list.flatMap((room) => room.gameId ? [and(eq(roomDarts.roomId, room.id), eq(roomDarts.gameId, room.gameId))] : []);
  if (!current.length) return byRoom;
  const rows = await db.select({ roomId: roomDarts.roomId, dart: roomDarts.dart }).from(roomDarts).where(or(...current))
    .orderBy(asc(roomDarts.roomId), asc(roomDarts.seq));
  for (const { roomId, dart } of rows) byRoom.get(roomId)?.push(dart);
  return byRoom;
}
