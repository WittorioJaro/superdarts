import { BOARD, Dartboard } from "@/components/dartboard";
import { RINGS, SEGMENTS, dartPoint, wedgePath } from "@/lib/board-geometry";
import { type Dart, dartLabel } from "@/lib/darts/board";
import type { BaseState } from "@/lib/darts/engine";
import type { GamePlayer } from "@/lib/game-store";

/** A drawn board where every dart lands as it's scored. Stands in for a camera that isn't there. */
export function LiveBoard({ id, state, players }: { id: string; state: BaseState; players: GamePlayer[] }) {
  const { C, R } = BOARD;
  const at = state.open ?? state.turns.length - 1;
  const turn = state.turns[at];
  const darts = turn?.darts ?? [];
  const last = darts.at(-1);
  const color = turn ? players[turn.player].color : "";
  return (
    <Dartboard label={darts.length ? `Darts: ${darts.map(dartLabel).join(", ")}` : "Dartboard"} className="absolute inset-0 h-full w-full">
      {last && <Bed key={`${id}:${at}:${darts.length}`} dart={last} />}
      {darts.map((d, i) => {
        // We know the bed, not the spot, so it lands somewhere inside it.
        const [x, y] = dartPoint(C, C, R, d, at * 3 + i + 1);
        return (
          <g key={`${id}:${at}:${i}`}>
            <circle cx={x} cy={y} r={5} fill="none" stroke={color} strokeWidth={1.5} className="tv-ripple" />
            <circle cx={x} cy={y} r={5.5} fill={color} stroke="var(--color-ink)" strokeWidth={1.8} className="tv-landed" />
          </g>
        );
      })}
    </Dartboard>
  );
}

/** Lights up the bed a dart landed in. */
function Bed({ dart: d }: { dart: Dart }) {
  const { C, R } = BOARD;
  const look = { fill: "var(--color-brass)", className: "tv-bed" };
  if (d.m === 0) return null;
  if (d.s === 25) return <circle cx={C} cy={C} r={R * (d.m === 2 ? RINGS.bull : RINGS.outerBull)} {...look} />;
  const { a0, a1 } = SEGMENTS.find((s) => s.n === d.s)!;
  const rings = d.m === 3 ? [[RINGS.trebleIn, RINGS.trebleOut]] : d.m === 2 ? [[RINGS.doubleIn, 1]] : [[RINGS.outerBull, RINGS.trebleIn], [RINGS.trebleOut, RINGS.doubleIn]];
  return rings.map(([from, to]) => <path key={from} d={wedgePath(C, C, R * from, R * to, a0, a1)} {...look} />);
}
