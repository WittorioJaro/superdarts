import type { Dart } from "../darts/board";
import type { ConfigMap } from "../darts/modes";
import type { GamePlayer } from "../game-store";

/**
 * A tournament on one board. The tournament server keeps it and everyone's screens follow; the same pure functions
 * in `engine.ts` run on both sides, so the scorer can show a dart before the server has it.
 */

/** `league` is everyone against everyone; `knockout` is the ladder; `league_knockout` plays the ladder with the league's best. */
export type TournamentFormat = "league" | "knockout" | "league_knockout";

export type TournamentGame = { mode: "x01"; config: ConfigMap["x01"] } | { mode: "cricket"; config: ConfigMap["cricket"] };

export interface TournamentSettings {
  format: TournamentFormat;
  game: TournamentGame;
  ranked: boolean;
  /** League only: everyone meets twice. */
  twice: boolean;
  /** How many go from the league to the ladder. */
  qualifiers: 2 | 4 | 8;
  /** Legs (or sets, when playing sets) to win the final, when it's longer than the other matches. */
  finalLength: number | null;
  thirdPlace: boolean;
}

/** Who plays: a known player, or whoever comes out of another match or the league table (`rank` 0 is first). */
export type Slot = { player: string } | { winnerOf: string } | { loserOf: string } | { rank: number };

export interface TournamentMatch {
  /** Also the id the game is saved under in everyone's stats. */
  id: string;
  stage: "league" | "knockout";
  /** Round within the stage, from 0. */
  round: number;
  name: string;
  slots: [Slot, Slot];
  game: TournamentGame;
  /** Which slot throws first. */
  first: 0 | 1;
  startedAt: string | null;
  darts: Dart[];
  /** Set once the result is confirmed. A walkover was never played out. */
  result: { winner: 0 | 1; walkover: boolean } | null;
  /** In the players' stats. */
  saved: boolean;
}

export interface Tournament {
  id: string;
  name: string;
  createdAt: string;
  settings: TournamentSettings;
  /** In seeding order. A pair is one entry here, with its two players in `members`. */
  players: GamePlayer[];
  /** In playing order. */
  matches: TournamentMatch[];
  /** The match on the board now. */
  activeId: string | null;
  /** Goes up by one with every change. */
  rev: number;
}

export type TournamentOp =
  | { type: "start"; matchId: string; first: 0 | 1 }
  /** `seq` is the dart's place in the match, so a repeated message can't score twice. */
  | { type: "throw"; matchId: string; seq: number; dart: Dart }
  | { type: "undo"; matchId: string; seq: number }
  | { type: "confirm"; matchId: string }
  | { type: "walkover"; matchId: string; winner: 0 | 1 }
  /** Takes a match off the board, or a walkover back. */
  | { type: "reset"; matchId: string };

export type DeviceRole = "score" | "camera" | "tv";
/** What a camera films. The TV shows one of each. */
export type CameraView = "board" | "player";
export interface Peer {
  id: string;
  as: DeviceRole;
  /** Cameras only. */
  view?: CameraView;
}

/** The secrets in each device's link. The scorer hands the other two out as QR codes. */
export interface TournamentKeys {
  score: string;
  camera: string;
  tv: string;
}

export type ClientMessage =
  | { type: "hello"; id: string; key: string; as: DeviceRole; view?: CameraView }
  | { type: "op"; n: number; op: TournamentOp }
  /** WebRTC setup between the camera and a TV. */
  | { type: "signal"; to: string; data: unknown }
  | { type: "sync" }
  | { type: "ping" };

export type ServerMessage =
  | { type: "welcome"; you: string; tournament: Tournament; peers: Peer[]; ice: RTCIceServer[]; links: Pick<TournamentKeys, "camera" | "tv"> | null }
  | { type: "denied"; error: string }
  | { type: "update"; rev: number; activeId: string | null; match: TournamentMatch }
  | { type: "snapshot"; tournament: Tournament }
  | { type: "ack"; n: number; ok: boolean; error?: string }
  | { type: "peers"; peers: Peer[] }
  | { type: "signal"; from: string; data: unknown }
  | { type: "pong" };

/** One of the host's tournaments on the tournament page. */
export interface TournamentSummary {
  id: string;
  name: string;
  createdAt: string;
  format: TournamentFormat;
  /** How many sides: players, or pairs. */
  players: number;
  pairs: boolean;
  played: number;
  matches: number;
  champion: string | null;
  key: string;
}
