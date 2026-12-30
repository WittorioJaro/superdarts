"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { saveTournamentMatch } from "@/app/tournament/actions";
import { Board, Flash, aimFor, headerDetail } from "@/app/play/counter";
import { Summary } from "@/app/play/summary";
import { CallerButton } from "@/components/caller-settings";
import { GoodDarts } from "@/components/good-darts";
import { Pad, TotalPad } from "@/components/pad";
import { SideAvatar } from "@/components/side";
import { Sheet } from "@/components/ui";
import { type Dart, visitTotal } from "@/lib/darts/board";
import { isCheckoutPossible } from "@/lib/darts/checkout";
import { gameDetail, gameTitle } from "@/lib/darts/labels";
import type { StateMap } from "@/lib/darts/modes";
import { type X01Config, visitTotalNeeds } from "@/lib/darts/modes/x01";
import { gameStore } from "@/lib/game-store";
import type { ConnectionView, TournamentConnection } from "@/lib/tournament/connection";
import { activeMatch, asGame, champion, inPairs, isReady, isSaveable, matchState, playerIn, upNext } from "@/lib/tournament/engine";
import type { Tournament, TournamentMatch } from "@/lib/tournament/types";
import { useWakeLock } from "@/lib/use-wake-lock";
import { Device, type DeviceProps, Reconnecting } from "../device";
import { Ladder, LeagueTable, MatchCard, Side } from "../overview";
import { useCaller, useMoment } from "../use-live-match";
import { DevicesButton } from "./devices";

type View = ConnectionView & { tournament: Tournament };
type Props = { conn: TournamentConnection; view: View };

/** The iPad next to the board: picks the match, scores it, and hands out the camera and TV links. */
export function Score(props: DeviceProps) {
  return (
    <Device as="score" {...props}>
      {(conn, view, key) => <Scorer conn={conn} view={view} linkKey={key} />}
    </Device>
  );
}

const ALSO_CALL = "tournament-ipad-calls";

function Scorer({ conn, view, linkKey }: Props & { linkKey: string }) {
  const t = view.tournament;
  useWakeLock();
  const problem = useSaves(view, linkKey);
  const active = activeMatch(t);
  const game = active && asGame(t, active);
  const live = active && game ? { game, state: matchState(active) } : null;

  // With a TV on, it does the calling. Two callers a moment apart sound like an echo.
  const tv = view.peers.some((p) => p.as === "tv");
  const [alsoCall, setAlsoCall] = useState(() => gameStore.prefs(ALSO_CALL, false));
  useCaller(live, !tv || alsoCall);
  const devices = (
    <DevicesButton
      view={view}
      alsoCall={alsoCall}
      onAlsoCall={(on) => {
        setAlsoCall(on);
        gameStore.setPref(ALSO_CALL, on);
      }}
    />
  );

  return (
    <>
      {active && live ? <Match key={active.id} conn={conn} view={view} match={active} live={live} devices={devices} /> : <Lobby conn={conn} view={view} devices={devices} problem={problem} />}
      {view.error && (
        <p role="alert" className="pointer-events-none fixed inset-x-0 bottom-6 z-30 mx-auto w-fit rounded-2xl bg-double px-5 py-3 font-semibold shadow-xl">
          {view.error}
        </p>
      )}
    </>
  );
}

/** Puts confirmed matches in the players' stats, and keeps trying: the match is safe on the tournament server meanwhile. */
function useSaves(view: View, key: string): string | null {
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refused, setRefused] = useState<string[]>([]);
  const t = view.tournament;
  const ready = view.connected && view.pending === 0;
  const waiting = ready ? t.matches.find((m) => isSaveable(t, m) && !m.saved && !refused.includes(m.id))?.id : undefined;
  useEffect(() => {
    if (!waiting) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Saving twice is harmless. Once it's saved the server says so to every screen, and `waiting` moves on.
    void saveTournamentMatch({ id: t.id, key, matchId: waiting })
      .catch(() => ({ ok: false as const, retry: true, error: "Can't reach Superdarts." }))
      .then((res) => {
        if (gone) return;
        setProblem(res.ok ? null : `A match isn't in the stats yet. ${res.error}`);
        if (!res.ok && !res.retry) setRefused((ids) => [...ids, waiting]);
        else timer = setTimeout(() => setAttempt((n) => n + 1), 20_000);
      });
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [waiting, attempt, t.id, key]);
  return problem;
}

const big = "h-16 rounded-2xl font-display text-2xl font-bold transition active:scale-[0.98]";

function Lobby({ conn, view, devices, problem }: Props & { devices: React.ReactNode; problem: string | null }) {
  const t = view.tournament;
  const [chosen, setChosen] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const next = upNext(t);
  const match = next.find((m) => m.id === chosen) ?? next[0];
  const winner = champion(t);
  const edited = t.matches.find((m) => m.id === editing) ?? null;
  const league = t.matches.filter((m) => m.stage === "league");

  const action = (m: TournamentMatch) =>
    isReady(t, m) && m.id !== match?.id ? (
      <button type="button" onClick={() => setChosen(m.id)} className="mt-1 h-10 rounded-xl bg-felt font-semibold hover:bg-wire">
        Play this next
      </button>
    ) : m.result?.walkover ? (
      <button type="button" onClick={() => conn.do({ type: "reset", matchId: m.id })} className="mt-1 h-10 rounded-xl text-dim hover:text-chalk">
        Take back the walkover
      </button>
    ) : null;

  return (
    <main className="safe-top safe-bottom mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-5 pb-10 sm:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <div className="min-w-0">
          <Link href="/" className="text-dim hover:text-chalk">
            Superdarts
          </Link>
          <h1 className="truncate pb-1 font-display text-5xl font-extrabold tracking-tight">{t.name}</h1>
        </div>
        <div className="flex items-center gap-2">
          {!view.connected && <Reconnecting />}
          <CallerButton className="flex h-12 w-12 items-center justify-center rounded-xl hover:bg-cabinet" />
          {devices}
        </div>
      </header>

      {winner && (
        <section className="flex flex-col items-center gap-3 rounded-[2rem] bg-brass p-8 text-center text-ink">
          <span className="text-lg font-semibold">Champion</span>
          <span className="font-display text-7xl leading-none font-extrabold">{winner.name}</span>
        </section>
      )}

      {match && (
        <section aria-label="Next match" className="flex flex-col gap-4 rounded-[2rem] bg-felt p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-display text-3xl font-bold">Next: {match.name.toLowerCase()}</h2>
            <span className="text-dim">
              {gameTitle(match.game.mode, match.game.config as never)}. {gameDetail(match.game.mode, match.game.config as never)}
            </span>
          </div>
          <p className="text-lg text-dim">{inPairs(t) ? "Throw for the bull, then tap the pair that starts. Partners take turns, three darts each." : "Throw for the bull, then tap whoever starts."}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {([0, 1] as const).map((slot) => {
              const p = playerIn(t, match.slots[slot])!;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => conn.do({ type: "start", matchId: match.id, first: slot })}
                  className="flex min-h-28 items-center gap-4 rounded-3xl bg-ink/50 p-5 text-left transition hover:bg-ink active:scale-[0.98]"
                >
                  <SideAvatar player={p} size={56} />
                  <span className="min-w-0">
                    <span className="block truncate font-display text-4xl font-bold">{p.name}</span>
                    <span className="text-brass">{p.members ? `Throw first, ${p.members[0].name.split(" ")[0]} to start` : "Throws first"}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <button type="button" onClick={() => setEditing(match.id)} className="self-start text-dim hover:text-chalk">
            Somebody can&apos;t play?
          </button>
        </section>
      )}
      {problem && <p className="text-dim">{problem}</p>}

      {league.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="font-display text-2xl font-bold">Table</h2>
          <LeagueTable t={t} />
        </section>
      )}
      {t.settings.format !== "league" && (
        <section className="flex flex-col gap-3">
          <h2 className="font-display text-2xl font-bold">Ladder</h2>
          <Ladder t={t} action={action} />
        </section>
      )}
      {league.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="font-display text-2xl font-bold">Matches</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {league.map((m) => (
              <MatchCard key={m.id} t={t} m={m}>
                {action(m)}
              </MatchCard>
            ))}
          </div>
        </section>
      )}

      <Sheet open={!!edited} onClose={() => setEditing(null)} label="Walkover">
        {edited && <Walkover t={t} match={edited} conn={conn} onDone={() => setEditing(null)} />}
      </Sheet>
    </main>
  );
}

function Walkover({ t, match, conn, onDone }: { t: Tournament; match: TournamentMatch; conn: TournamentConnection; onDone: () => void }) {
  return (
    <div className="flex flex-col gap-3">
      <h2 className="font-display text-3xl font-bold">Who goes through?</h2>
      <p className="mb-2 text-dim">The other {inPairs(t) ? "pair" : "player"} gives the match away. It counts in the tournament but not in anyone&apos;s stats.</p>
      {([0, 1] as const).map((winner) => (
        <button
          key={winner}
          type="button"
          onClick={() => {
            conn.do({ type: "walkover", matchId: match.id, winner });
            onDone();
          }}
          className={`${big} flex items-center justify-center bg-felt hover:bg-wire`}
        >
          <Side t={t} slot={match.slots[winner]} />
        </button>
      ))}
      <button type="button" onClick={onDone} className={`${big} text-dim`}>
        Cancel
      </button>
    </div>
  );
}

function Match({
  conn,
  view,
  match,
  live,
  devices,
}: Props & { match: TournamentMatch; live: NonNullable<Parameters<typeof useCaller>[0]>; devices: React.ReactNode }) {
  const t = view.tournament;
  const { game, state } = live;
  const moment = useMoment(live);
  const [menu, setMenu] = useState(false);
  const [entry, setEntry] = useState<"darts" | "total">(() => (game.mode === "x01" ? gameStore.prefs("entry", "darts") : "darts"));

  // Read from the connection, not this render: two quick taps can both land before the screen has caught up.
  const latest = () => conn.getSnapshot().tournament?.matches.find((m) => m.id === match.id);
  function throwDart(d: Dart) {
    const m = latest();
    if (m && !matchState(m).finished) conn.do({ type: "throw", matchId: m.id, seq: m.darts.length, dart: { ...d, t: Date.now() } });
  }
  function undo() {
    const m = latest();
    if (m?.darts.length) conn.do({ type: "undo", matchId: m.id, seq: m.darts.length - 1 });
  }

  if (state.finished) {
    return (
      <main className="safe-top safe-bottom flex flex-1 flex-col">
        <Summary
          game={game}
          state={state}
          stopped={false}
          onUndo={undo}
          onDone={() => conn.do({ type: "confirm", matchId: match.id })}
          doneLabel="Confirm result"
          note="Undo now if the last dart was wrong. A confirmed result stays."
          plan={null}
        />
      </main>
    );
  }

  const { targets, quick } = aimFor(game, state);
  const visitOpen = state.open !== null && state.turns[state.open].darts.length > 0;
  const pad = { onUndo: undo, canUndo: game.darts.length > 0 };

  return (
    <main className="locked safe-top safe-bottom fixed inset-0 flex flex-col gap-3 px-3 sm:px-4">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3">
        <button type="button" onClick={() => setMenu(true)} className="h-12 rounded-xl px-3 font-medium text-dim hover:bg-cabinet hover:text-chalk">
          Stop
        </button>
        <p className="min-w-0 truncate text-center">
          <span className="font-display text-2xl font-bold">{match.name}</span>
          <span className="ml-3 hidden text-dim md:inline">
            {gameTitle(game.mode, game.config as never)}. {headerDetail(game, state)}
          </span>
        </p>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {!view.connected && <Reconnecting />}
          <CallerButton className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl hover:bg-cabinet" />
          {devices}
          {game.mode === "x01" && (
            <div className="flex rounded-xl bg-cabinet p-1" role="group" aria-label="Enter scores as">
              {(["darts", "total"] as const).map((e) => (
                <button
                  key={e}
                  type="button"
                  aria-pressed={entry === e}
                  disabled={visitOpen && e === "total"}
                  onClick={() => {
                    setEntry(e);
                    gameStore.setPref("entry", e);
                  }}
                  className={`h-10 rounded-lg px-3 font-medium transition disabled:opacity-40 ${entry === e ? "bg-chalk text-ink" : "text-dim hover:text-chalk"}`}
                >
                  {e === "darts" ? "Darts" : "Total"}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      <div className="grid min-h-0 flex-1 gap-3 portrait:grid-cols-[minmax(0,1fr)] portrait:grid-rows-[minmax(0,1fr)_minmax(0,1.15fr)] landscape:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="min-h-0 min-w-0">
          <Board game={game} state={state} />
        </div>
        <div className="min-h-0 min-w-0">
          {game.mode === "x01" && entry === "total" && !visitOpen ? (
            <TotalPad
              {...pad}
              onTotal={(total, opts) => {
                try {
                  throwDart(visitTotal(total, opts));
                } catch {
                  // The pad only offers possible combinations.
                }
              }}
              canFinish={(total, n) => isCheckoutPossible(total, n, (game.config as X01Config).out)}
              needs={(total) => visitTotalNeeds(state as StateMap["x01"], game.config as X01Config, total)}
            />
          ) : (
            <Pad {...pad} onDart={throwDart} targets={targets} quick={quick} />
          )}
        </div>
      </div>

      {moment?.event && <Flash key={moment.key} event={moment.event} game={game} />}
      {moment?.goodDarts && <GoodDarts key={`${moment.key}:26`} player={moment.goodDarts} />}

      <Sheet open={menu} onClose={() => setMenu(false)} label="Stop the match">
        <div className="flex flex-col gap-3">
          <h2 className="font-display text-3xl font-bold">Stop this match?</h2>
          <p className="mb-2 text-dim">Its darts are thrown away. Play it again later, or give it to whoever is staying.</p>
          <button type="button" onClick={() => conn.do({ type: "reset", matchId: match.id })} className={`${big} bg-chalk text-ink`}>
            Play it later
          </button>
          {([0, 1] as const).map((winner) => (
            <button key={winner} type="button" onClick={() => conn.do({ type: "walkover", matchId: match.id, winner })} className={`${big} border-2 border-double text-double`}>
              {playerIn(t, match.slots[winner])?.name} {inPairs(t) ? "win" : "wins"}, the other{inPairs(t) ? "s" : ""} gave up
            </button>
          ))}
          <button type="button" onClick={() => setMenu(false)} className={`${big} text-dim`}>
            Keep playing
          </button>
        </div>
      </Sheet>
    </main>
  );
}
