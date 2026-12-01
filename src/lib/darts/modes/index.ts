import type { Dart } from "../board";
import type { BaseState, PlayerResult } from "../engine";
import * as C from "./cricket";
import * as O from "./onetwentyone";
import * as T from "./target";
import * as P from "./practice";
import { type X01Config, type X01State, x01Apply, x01Init, x01Results } from "./x01";

export type ModeId = "x01" | "scoring" | "around" | "bobs27" | "doubles" | "checkout" | "shanghai" | "cricket" | "onetwentyone" | "target";

export interface ConfigMap {
  cricket: C.CricketConfig;
  onetwentyone: O.OneTwentyOneConfig;
  target: T.TargetConfig;
  x01: X01Config;
  scoring: P.ScoringConfig;
  around: P.AroundConfig;
  bobs27: P.BobsConfig;
  doubles: P.DoublesConfig;
  checkout: P.CheckoutConfig;
  shanghai: P.ShanghaiConfig;
}

export interface StateMap {
  cricket: C.CricketState;
  onetwentyone: O.OneTwentyOneState;
  target: T.TargetState;
  x01: X01State;
  scoring: P.ScoringState;
  around: P.AroundState;
  bobs27: P.BobsState;
  doubles: P.DoublesState;
  checkout: P.CheckoutState;
  shanghai: P.ShanghaiState;
}

interface Engine<M extends ModeId> {
  init(config: ConfigMap[M], players: number): StateMap[M];
  apply(state: StateMap[M], dart: Dart, config: ConfigMap[M]): void;
  results(state: StateMap[M], config: ConfigMap[M]): PlayerResult[];
}

export const ENGINES: { [M in ModeId]: Engine<M> } = {
  cricket: { init: C.cricketInit, apply: C.cricketApply, results: C.cricketResults },
  onetwentyone: { init: O.onetwentyoneInit, apply: O.onetwentyoneApply, results: O.onetwentyoneResults },
  target: { init: T.targetInit, apply: T.targetApply, results: T.targetResults },
  x01: { init: x01Init, apply: x01Apply, results: x01Results },
  scoring: { init: P.scoringInit, apply: P.scoringApply, results: P.scoringResults },
  around: { init: P.aroundInit, apply: P.aroundApply, results: P.aroundResults },
  bobs27: { init: P.bobsInit, apply: (s, d) => P.bobsApply(s, d), results: P.bobsResults },
  doubles: { init: P.doublesInit, apply: P.doublesApply, results: P.doublesResults },
  checkout: { init: P.checkoutInit, apply: P.checkoutApply, results: P.checkoutResults },
  shanghai: { init: P.shanghaiInit, apply: P.shanghaiApply, results: P.shanghaiResults },
};

/**
 * Rebuild a game's state from its full dart history. Undo is just replaying one dart fewer.
 * `afterDart` sees the state after each dart the game took, exactly as it stood when that dart was thrown.
 */
export function replay<M extends ModeId>(
  mode: M,
  config: ConfigMap[M],
  players: number,
  darts: Dart[],
  afterDart?: (state: StateMap[M]) => void,
): StateMap[M] {
  const engine = ENGINES[mode] as Engine<M>;
  const state = engine.init(config, players);
  for (const d of darts) {
    if ((state as BaseState).finished) break;
    if (d.v && mode !== "x01") continue;
    engine.apply(state, d, config);
    afterDart?.(state);
  }
  return state;
}

export function isModeId(mode: string): mode is ModeId {
  return Object.hasOwn(ENGINES, mode);
}

export function results<M extends ModeId>(mode: M, state: StateMap[M], config: ConfigMap[M]): PlayerResult[] {
  return (ENGINES[mode] as Engine<M>).results(state, config);
}

export interface ModeInfo {
  name: string;
  blurb: string;
  /** What the headline score means, and which direction is better. */
  scoreLabel: string;
  better: "higher" | "lower";
  /** Visits feed the scoring averages. */
  scoring: boolean;
}

export const MODES: Record<ModeId, ModeInfo> = {
  cricket: { name: "Cricket", blurb: "Close 20 to 15 and bull.", scoreLabel: "Legs won", better: "higher", scoring: false },
  onetwentyone: { name: "121 challenge", blurb: "Finish, then raise the target.", scoreLabel: "Highest finish", better: "higher", scoring: false },
  target: { name: "Target practice", blurb: "Work on a chosen ring and number.", scoreLabel: "Hits", better: "higher", scoring: false },
  x01: {
    name: "X01",
    blurb: "Count down to zero.",
    scoreLabel: "Legs won",
    better: "higher",
    scoring: true,
  },
  scoring: {
    name: "Free throw",
    blurb: "Throw at anything. Every visit counts towards your average.",
    scoreLabel: "Points",
    better: "higher",
    scoring: true,
  },
  around: {
    name: "Around the clock",
    blurb: "Hit 1 through 20, then the bull, in order.",
    scoreLabel: "Darts used",
    better: "lower",
    scoring: false,
  },
  bobs27: {
    name: "Bob's 27",
    blurb: "Start on 27. Three darts at each double. Miss them all and you lose its value.",
    scoreLabel: "Score",
    better: "higher",
    scoring: false,
  },
  doubles: {
    name: "Doubles",
    blurb: "Three darts at every double and the bull.",
    scoreLabel: "Doubles hit",
    better: "higher",
    scoring: false,
  },
  checkout: {
    name: "Checkouts",
    blurb: "Random finishes. Take each one out on a double.",
    scoreLabel: "Finishes",
    better: "higher",
    scoring: false,
  },
  shanghai: {
    name: "Shanghai",
    blurb: "One number per round. Single, double and treble in a visit is a Shanghai.",
    scoreLabel: "Points",
    better: "higher",
    scoring: false,
  },
};

export type AnyConfig = ConfigMap[ModeId];
export type AnyState = StateMap[ModeId];
