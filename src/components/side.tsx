import { Avatar } from "@/components/ui";
import type { BaseState } from "@/lib/darts/engine";
import { throwerOf } from "@/lib/darts/sides";
import type { GamePlayer } from "@/lib/game-store";

/** A player's picture, or both partners' overlapping. */
export function SideAvatar({ player, size }: { player: GamePlayer; size: number }) {
  if (!player.members) return <Avatar name={player.name} color={player.color} url={player.avatarUrl} size={size} />;
  return (
    <span className="flex shrink-0">
      {player.members.map((m, i) => (
        <span key={m.id} className="flex" style={{ marginLeft: i ? size * -0.25 : 0 }}>
          <Avatar name={m.name} color={m.color} url={m.avatarUrl} size={size} />
        </span>
      ))}
    </span>
  );
}

/** A side's name. While a pair is throwing, the partner at the oche stands out. */
export function SideName({ player, state, side, active }: { player: GamePlayer; state: BaseState; side: number; active: boolean }) {
  if (!player.members || !active) return player.name;
  const up = throwerOf(player, state, side);
  return player.members.map((m, i) => (
    <span key={m.id}>
      {i > 0 && <span className="text-dim"> & </span>}
      <span className={m.id === up.id ? "text-brass" : "font-medium text-dim"}>{m.name.split(" ")[0]}</span>
    </span>
  ));
}
