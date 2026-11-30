import { beforeEach, describe, expect, it, vi } from "vitest";
import { roomDarts, roomPlayers, rooms } from "@/db/schema";
import { MISS, visitTotal } from "@/lib/darts/board";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ currentPlayer: vi.fn(), transaction: vi.fn() }));
vi.mock("@/db", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/auth", () => ({ getCurrentPlayer: mocks.currentPlayer }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), updateTag: vi.fn() }));
import { undoRoomDart } from "./online-actions";

const me = "00000000-0000-4000-8000-000000000001", friend = "00000000-0000-4000-8000-000000000002";
const roomId = "20000000-0000-4000-8000-000000000001", gameId = "30000000-0000-4000-8000-000000000001";
const longAgo = new Date("2026-11-27T12:00:00.000Z");
const room = { id: roomId, code: "ABCD", hostId: friend, status: "playing", mode: "x01", ranked: false,
  config: { startScore: 501, out: "double", legs: 1, sets: 1 }, gameId, gameStartedAt: longAgo, createdAt: longAgo, updatedAt: longAgo };
const darts = [{ seq: 0, playerId: friend, dart: visitTotal(60) }, { seq: 1, playerId: me, dart: MISS }];

/** A transaction that answers the room, member, dart and saved-game reads and records every write. */
function fakeTransaction() {
  const writes: { kind: "delete" | "update"; table: unknown; values?: Record<string, unknown> }[] = [];
  const rows = (table: unknown) => table === rooms ? [room]
    : table === roomPlayers ? [{ roomId, playerId: friend, position: 0 }, { roomId, playerId: me, position: 1 }]
      : table === roomDarts ? darts : [];
  const tx = {
    select: () => ({ from: (table: unknown) => ({ where: () => {
      const result = Promise.resolve(rows(table));
      return Object.assign(result, { for: async () => rows(table), orderBy: async () => rows(table) });
    } }) }),
    delete: (table: unknown) => ({ where: async () => { writes.push({ kind: "delete", table }); } }),
    update: (table: unknown) => ({ set: (values: Record<string, unknown>) => ({ where: async () => { writes.push({ kind: "update", table, values }); } }) }),
  };
  return { tx, writes };
}

beforeEach(() => {
  mocks.currentPlayer.mockReset().mockResolvedValue({ id: me });
  mocks.transaction.mockReset();
});

describe("undoing a room dart", () => {
  it("counts as room activity, so an idle game doesn't drop off the Online list once its newest dart is gone", async () => {
    const { tx, writes } = fakeTransaction();
    mocks.transaction.mockImplementation(async (action) => action(tx));
    const before = Date.now();
    expect(await undoRoomDart(roomId, gameId, 1)).toEqual({ ok: true });
    expect(writes.map((w) => [w.kind, w.table])).toEqual([["delete", roomDarts], ["update", rooms]]);
    expect((writes[1].values?.updatedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it("leaves the room untouched when the undo is rejected", async () => {
    const { tx, writes } = fakeTransaction();
    mocks.transaction.mockImplementation(async (action) => action(tx));
    expect(await undoRoomDart(roomId, gameId, 0)).toEqual({ ok: false, error: "conflict" });
    expect(writes).toEqual([]);
  });
});
