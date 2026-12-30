import { z } from "zod";
import { configSchemas, dartSchema } from "../darts/schemas";

/** What the tournament server accepts from outside. */

const game = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("x01"), config: configSchemas.x01 }),
  z.object({ mode: z.literal("cricket"), config: configSchemas.cricket }),
]);

export const settingsSchema = z.object({
  format: z.enum(["league", "knockout", "league_knockout"]),
  game,
  ranked: z.boolean(),
  twice: z.boolean(),
  qualifiers: z.union([z.literal(2), z.literal(4), z.literal(8)]),
  finalLength: z.number().int().min(1).max(11).nullable(),
  thirdPlace: z.boolean(),
});

export const nameSchema = z.string().trim().min(1).max(60);
export const MAX_PLAYERS = 32;
/** A league grows with the square of its players: 16 already means 120 matches on one board. */
export const MAX_LEAGUE_PLAYERS = 16;
const uniqueIds = (ids: string[]) => new Set(ids).size === ids.length;
export const playerIdsSchema = z.array(z.uuid()).min(2).max(MAX_PLAYERS).refine(uniqueIds, "A player was listed twice.");

const player = z.object({ id: z.uuid(), name: z.string().min(1), color: z.string(), avatarUrl: z.string().nullish() });

export const createSchema = z
  .object({
    ownerId: z.uuid(),
    name: nameSchema,
    players: z
      .array(player.extend({ members: z.array(player).length(2).optional() }))
      .min(2)
      .max(MAX_PLAYERS)
      .refine((ps) => uniqueIds(ps.map((p) => p.id)) && uniqueIds(ps.flatMap((p) => p.members ?? [p]).map((p) => p.id)), "A player was listed twice.")
      .refine((ps) => ps.every((p) => !p.members === !ps[0].members), "Pairs only play against pairs."),
    settings: settingsSchema,
  })
  .refine((c) => c.settings.format === "knockout" || c.players.length <= MAX_LEAGUE_PLAYERS, `A league takes up to ${MAX_LEAGUE_PLAYERS} players.`);

/** Tournament ids and link keys, as the server makes them. */
export const tokenSchema = z.string().regex(/^[\w-]{1,128}$/);

const matchId = z.uuid();
const slot = z.union([z.literal(0), z.literal(1)]);
const seq = z.number().int().min(0).max(5000);
export const opSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), matchId, first: slot }),
  z.object({ type: z.literal("throw"), matchId, seq, dart: dartSchema }),
  z.object({ type: z.literal("undo"), matchId, seq }),
  z.object({ type: z.literal("confirm"), matchId }),
  z.object({ type: z.literal("walkover"), matchId, winner: slot }),
  z.object({ type: z.literal("reset"), matchId }),
]);

const role = z.enum(["score", "camera", "tv"]);
export const cameraViewSchema = z.enum(["board", "player"]);
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), id: z.string().max(64), key: z.string().max(128), as: role, view: cameraViewSchema.optional() }),
  z.object({ type: z.literal("op"), n: z.number().int(), op: opSchema }),
  z.object({ type: z.literal("signal"), to: z.string().max(64), data: z.unknown() }),
  z.object({ type: z.literal("sync") }),
  z.object({ type: z.literal("ping") }),
]);
