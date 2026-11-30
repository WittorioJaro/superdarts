import type { Dart } from "./darts/board";
import { isGameFinished } from "./darts/rooms";
import type { RoomListStatus, RoomSettings, RoomStatus } from "./rooms-types";

/** A lobby or a game nobody has touched for this long is abandoned. It stays reachable by its code and link. */
export const IDLE_ROOM_MS = 24 * 60 * 60 * 1000;
/** A saved game's room is only worth reopening for a rematch, which happens straight away. */
export const FINISHED_ROOM_MS = 60 * 60 * 1000;

export interface RoomListFacts {
  status: RoomStatus;
  settings: RoomSettings;
  playerCount: number;
  /** Null in the lobby. */
  game: {
    /** The current game is in everyone's stats. */
    saved: boolean;
    /** Only needed for an unsaved game. Null when they weren't loaded. */
    darts: Dart[] | null;
  } | null;
  /** Latest of any room change and the current game's last dart. Darts don't bump the room's own `updatedAt`. */
  lastActiveAt: Date;
}

/** The oldest activity a room can have and still be listed, unless it holds an unsaved finished game. */
export function listCutoff(now: Date) {
  return new Date(now.getTime() - IDLE_ROOM_MS);
}

/**
 * What the Online page shows for a room, or null to leave it off the list.
 * Rooms stay `playing` after their game is saved so the players can rematch, so the stored
 * status alone can't tell a live game from a finished or abandoned one.
 */
export function listedStatus(room: RoomListFacts, now: Date): RoomListStatus | null {
  if (room.status === "closed") return null;
  const idle = now.getTime() - room.lastActiveAt.getTime();
  if (room.status === "lobby" || !room.game) return idle < IDLE_ROOM_MS ? "waiting" : null;
  if (room.game.saved) return idle < FINISHED_ROOM_MS ? "finished" : null;
  const { mode, config } = room.settings;
  // A finished game that never got saved stays listed however old it is: opening the room saves it.
  if (room.game.darts && isGameFinished(mode, config, room.playerCount, room.game.darts)) return "finished";
  return idle < IDLE_ROOM_MS ? "playing" : null;
}
