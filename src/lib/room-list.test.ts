import { describe, expect, it } from "vitest";
import { MISS, type Dart } from "./darts/board";
import { FINISHED_ROOM_MS, IDLE_ROOM_MS, listCutoff, listedStatus, type RoomListFacts } from "./room-list";

const now = new Date("2026-11-30T19:35:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const minute = 60_000;
const x01 = { mode: "x01", config: { startScore: 101, out: "double", legs: 1, sets: 1 }, ranked: false } as const;
// 101 checked out by the first player: T20, S1, D20.
const won: Dart[] = [{ s: 20, m: 3 }, { s: 1, m: 1 }, { s: 20, m: 2 }];
const underway: Dart[] = [MISS, MISS, MISS];

function room(facts: Partial<RoomListFacts>): RoomListFacts {
  return { status: "playing", settings: x01, playerCount: 2, game: { saved: false, darts: underway }, lastActiveAt: now, ...facts };
}

describe("rooms on the Online page", () => {
  it("never lists a closed room", () => {
    expect(listedStatus(room({ status: "closed" }), now)).toBeNull();
  });

  it("lists a lobby as waiting until it has been idle a day", () => {
    expect(listedStatus(room({ status: "lobby", game: null, lastActiveAt: ago(IDLE_ROOM_MS - minute) }), now)).toBe("waiting");
    expect(listedStatus(room({ status: "lobby", game: null, lastActiveAt: ago(IDLE_ROOM_MS) }), now)).toBeNull();
  });

  it("keeps a resumable game listed as playing for a day after its last dart", () => {
    expect(listedStatus(room({ lastActiveAt: ago(IDLE_ROOM_MS - minute) }), now)).toBe("playing");
    expect(listedStatus(room({ lastActiveAt: ago(IDLE_ROOM_MS + minute) }), now)).toBeNull();
  });

  it("shows a saved game as finished, not playing, and drops it once the rematch window has passed", () => {
    const saved = { saved: true, darts: null };
    expect(listedStatus(room({ game: saved, lastActiveAt: ago(5 * minute) }), now)).toBe("finished");
    expect(listedStatus(room({ game: saved, lastActiveAt: ago(FINISHED_ROOM_MS) }), now)).toBeNull();
    expect(listedStatus(room({ game: saved, lastActiveAt: ago(3 * IDLE_ROOM_MS) }), now)).toBeNull();
  });

  it("keeps a finished game that was never saved listed however old, so opening it can save the result", () => {
    expect(listedStatus(room({ game: { saved: false, darts: won }, lastActiveAt: ago(minute) }), now)).toBe("finished");
    expect(listedStatus(room({ game: { saved: false, darts: won }, lastActiveAt: ago(30 * IDLE_ROOM_MS) }), now)).toBe("finished");
  });

  it("only lets the database skip rooms older than the idle limit", () => {
    expect(listCutoff(now)).toEqual(ago(IDLE_ROOM_MS));
  });
});
