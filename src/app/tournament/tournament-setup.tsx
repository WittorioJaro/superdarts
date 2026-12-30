"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AddPlayerSheet } from "@/components/add-player";
import { DEFAULT_OPTS, type GameOpts, GameOptions, cricketConfig, x01Config } from "@/components/game-options";
import { Avatar, Segmented } from "@/components/ui";
import { pairName } from "@/lib/darts/sides";
import type { GamePlayer } from "@/lib/game-store";
import { createTournament as fixtures } from "@/lib/tournament/engine";
import { MAX_LEAGUE_PLAYERS, MAX_PLAYERS } from "@/lib/tournament/schemas";
import type { TournamentFormat, TournamentSettings } from "@/lib/tournament/types";
import { createTournament } from "./actions";
import { FORMAT_LABEL, scorerPath } from "./format";

const BLURB: Record<TournamentFormat, string> = {
  league: "Everybody plays everybody. Most wins takes it.",
  knockout: "Lose and you're out, win and you move up.",
  league_knockout: "Everybody plays everybody, then the best of them play the ladder.",
};

export function TournamentSetup({ players: initial, meId }: { players: GamePlayer[]; meId: string }) {
  const router = useRouter();
  const [players, setPlayers] = useState(initial);
  const [picked, setPicked] = useState<string[]>([meId]);
  const [name, setName] = useState("");
  const [format, setFormat] = useState<TournamentFormat>("league");
  const [draw, setDraw] = useState(true);
  const [pairs, setPairs] = useState<"random" | "picked" | null>(null);
  const [twice, setTwice] = useState(false);
  const [qualifiers, setQualifiers] = useState<2 | 4 | 8>(4);
  const [thirdPlace, setThirdPlace] = useState(false);
  const [finalLength, setFinalLength] = useState(0);
  const [opts, setOpts] = useState<GameOpts>({ ...DEFAULT_OPTS, legs: 2 });
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, startBusy] = useTransition();

  const sides = pairs ? Math.floor(picked.length / 2) : picked.length;
  const inOrder = pairs ? pairs === "picked" : !draw;
  // A match for third needs two beaten semi-finalists, so at least four on the ladder.
  const onLadder = format === "league" ? 0 : format === "knockout" ? sides : Math.min(qualifiers, sides);
  const canThird = onLadder >= 4;
  const canRank = !pairs && opts.game === "x01" && opts.startScore === 501;
  const settings: TournamentSettings = {
    format,
    game: opts.game === "cricket" ? { mode: "cricket", config: cricketConfig(opts) } : { mode: "x01", config: x01Config(opts) },
    ranked: canRank && opts.ranked,
    twice: format !== "knockout" && twice,
    qualifiers,
    finalLength: format !== "league" && finalLength ? finalLength : null,
    thirdPlace: canThird && thirdPlace,
  };
  // Sixteen pairs fill a league and are as many people as one tournament takes.
  const max = format === "knockout" || pairs ? MAX_PLAYERS : MAX_LEAGUE_PLAYERS;
  const fewest = pairs ? 4 : 2;
  const problem = picked.length < fewest ? `Pick at least ${pairs ? "four" : "two"} players` : pairs && picked.length % 2 ? "Someone needs a partner" : picked.length > max ? `${max} players at most` : null;
  const lineup = picked.map((id) => players.find((p) => p.id === id)!);
  let n = 0;
  const matches = problem ? 0 : fixtures({ id: "", name: "", players: lineup.slice(0, sides), settings }, () => String(n++)).matches.length;
  const inSets = opts.game === "x01" && opts.useSets && opts.sets > 1;

  function create() {
    startBusy(async () => {
      const title = name.trim() || `Darts ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long" })}`;
      const res = await createTournament({ name: title, playerIds: picked, settings, draw, pairs }).catch(() => null);
      if (!res) return setError("Couldn't reach the server. Check your connection and try again.");
      if (!res.ok) return setError(res.error);
      router.push(scorerPath(res.tournament));
    });
  }

  return (
    <div className="grid gap-8 pb-6 lg:grid-cols-[1.1fr_1fr]">
      <section aria-labelledby="who" className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between">
          <h2 id="who" className="font-display text-2xl font-bold">
            Who&apos;s in
          </h2>
          <span className="text-sm text-dim">{!inOrder ? `${picked.length} picked` : pairs ? "Tap partners one after the other" : "Tap in seeding order, best first"}</span>
        </div>
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {players.map((p) => {
            const at = picked.indexOf(p.id);
            return (
              <li key={p.id}>
                <button
                  type="button"
                  aria-pressed={at >= 0}
                  onClick={() => setPicked((ids) => (ids.includes(p.id) ? ids.filter((x) => x !== p.id) : [...ids, p.id]))}
                  className={`flex w-full items-center gap-3 rounded-2xl border-2 p-3 text-left transition active:scale-[0.98] ${
                    at >= 0 ? "border-chalk bg-felt" : "border-transparent bg-cabinet hover:bg-felt"
                  }`}
                >
                  <Avatar name={p.name} color={p.color} url={p.avatarUrl} size={44} />
                  <span className="min-w-0 flex-1 truncate text-lg font-semibold">{p.name}</span>
                  {at >= 0 && (
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-chalk font-display text-lg font-bold text-ink">{!inOrder ? "✓" : pairs ? Math.floor(at / 2) + 1 : at + 1}</span>
                  )}
                </button>
              </li>
            );
          })}
          <li>
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="flex h-full min-h-[68px] w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-wire text-dim transition hover:border-dim hover:text-chalk"
            >
              <span className="text-2xl leading-none">+</span> Add player
            </button>
          </li>
        </ul>
      </section>

      <section aria-labelledby="format" className="flex flex-col gap-6">
        <h2 id="format" className="font-display text-2xl font-bold">
          Format
        </h2>
        <label className="flex flex-col gap-2">
          <span className="text-sm font-medium text-dim">Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder="Friday night darts"
            className="h-14 rounded-xl border border-wire bg-ink px-4 text-xl outline-none placeholder:text-dim/60 focus:border-chalk"
          />
        </label>
        <div className="flex flex-col gap-2">
          <Segmented
            label="Sides"
            value={pairs ? "pairs" : "singles"}
            onChange={(v) => setPairs(v === "pairs" ? "random" : null)}
            options={[
              { value: "singles", label: "One on one" },
              { value: "pairs", label: "In pairs" },
            ]}
          />
          {pairs && <p className="text-dim">Partners share one score and take turns: three darts from you, three from the other pair, three from your partner. Either of you can finish the leg.</p>}
        </div>
        {pairs && (
          <div className="flex flex-col gap-2">
            <Segmented
              label="Partners"
              value={pairs}
              onChange={setPairs}
              options={[
                { value: "random", label: "Draw them" },
                { value: "picked", label: "As picked" },
              ]}
            />
            {pairs === "picked" && sides > 0 && (
              <ol className="flex flex-wrap gap-2">
                {Array.from({ length: sides }, (_, i) => (
                  <li key={i} className="rounded-xl bg-cabinet px-3 py-1.5 font-medium">
                    {i + 1}. {pairName(lineup.slice(i * 2, i * 2 + 2))}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
        <div className="flex flex-col gap-2">
          <Segmented label="Tournament" value={format} onChange={setFormat} options={(Object.keys(FORMAT_LABEL) as TournamentFormat[]).map((value) => ({ value, label: FORMAT_LABEL[value] }))} />
          <p className="text-dim">{BLURB[format]}</p>
        </div>
        {/* Partners drawn at random come in a random order already. */}
        {pairs !== "random" && (
          <Segmented
            label={format === "league" ? "Order of play" : "Draw"}
            value={draw ? "random" : "seeded"}
            onChange={(v) => setDraw(v === "random")}
            options={[
              { value: "random", label: "Random" },
              { value: "seeded", label: "As picked" },
            ]}
          />
        )}
        {format !== "knockout" && (
          <Segmented
            label="Everyone meets"
            value={twice ? 2 : 1}
            onChange={(v) => setTwice(v === 2)}
            options={[
              { value: 1, label: "Once" },
              { value: 2, label: "Twice" },
            ]}
          />
        )}
        {format === "league_knockout" && (
          <Segmented label="Go through to the ladder" value={qualifiers} onChange={setQualifiers} options={([2, 4, 8] as const).map((value) => ({ value, label: `Top ${value}` }))} />
        )}
        {format !== "league" && (
          <>
            {canThird && (
              <Segmented
                label="Match for third place"
                value={thirdPlace ? "yes" : "no"}
                onChange={(v) => setThirdPlace(v === "yes")}
                options={[
                  { value: "no", label: "No" },
                  { value: "yes", label: "Yes" },
                ]}
              />
            )}
            <Segmented
              label={`Final, first to … ${inSets ? "sets" : "legs"}`}
              value={finalLength}
              onChange={setFinalLength}
              options={[{ value: 0, label: "Same" }, ...[2, 3, 4, 5, 6, 7].map((value) => ({ value, label: String(value) }))]}
            />
          </>
        )}

        <h2 className="mt-2 font-display text-2xl font-bold">Each match</h2>
        <GameOptions opts={opts} onChange={setOpts} canRank={canRank} rankHint={pairs ? "Matches in pairs stay out of ratings and personal stats." : canRank ? "Counts towards everyone's 501 rating." : "Ratings are for 501."} />

        {error && (
          <p role="alert" className="text-double">
            {error}
          </p>
        )}
        <button
          type="button"
          onClick={create}
          disabled={!!problem || busy}
          className="mt-2 flex h-20 flex-col items-center justify-center rounded-2xl bg-double transition active:scale-[0.98] disabled:opacity-40"
        >
          <span className="font-display text-3xl leading-none font-bold">{problem ?? (busy ? "Setting up…" : "Create tournament")}</span>
          {!problem && (
            <span className="mt-1 text-sm text-chalk/80">
              {matches} {matches === 1 ? "match" : "matches"}, {pairs ? `${sides} pairs` : `${picked.length} players`}
            </span>
          )}
        </button>
      </section>

      <AddPlayerSheet
        open={adding}
        onClose={() => setAdding(false)}
        onAdded={(p) => {
          setPlayers((ps) => [...ps, p]);
          setPicked((ids) => [...ids, p.id]);
        }}
      />
    </div>
  );
}
