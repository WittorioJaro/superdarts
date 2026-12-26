"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Board, Flash } from "@/app/play/counter";
import { CallerControls } from "@/components/caller-settings";
import { GoodDarts } from "@/components/good-darts";
import { Avatar, Sheet } from "@/components/ui";
import { gameDetail, gameTitle } from "@/lib/darts/labels";
import type { ConnectionView, TournamentConnection } from "@/lib/tournament/connection";
import { activeMatch, asGame, champion, matchState, playerIn, scoreBySlot, upNext } from "@/lib/tournament/engine";
import { watchCamera } from "@/lib/tournament/media";
import type { Tournament } from "@/lib/tournament/types";
import { useWakeLock } from "@/lib/use-wake-lock";
import { Device, type DeviceProps, Message, Reconnecting } from "../device";
import { Ladder, LeagueTable } from "../overview";
import { useCaller, useMoment } from "../use-live-match";

/** The show: the board camera with the room's sound, the score, and the caller. Nobody touches it once it's running. */
export function Tv(props: DeviceProps) {
  const [started, setStarted] = useState(false);
  // Browsers only allow sound and full screen after a click, so it starts with one.
  if (!started) {
    return (
      <Message logo={props.logo} title="Tournament on the TV" body="Drag this window to the TV first. It plays the board camera, the sound of the room and the caller.">
        <button
          type="button"
          onClick={() => {
            setStarted(true);
            void document.documentElement.requestFullscreen?.().catch(() => {});
          }}
          className="h-16 w-full max-w-xs rounded-2xl bg-double font-display text-2xl font-bold transition active:scale-[0.98]"
        >
          Start the stream
        </button>
        <p className="max-w-md text-sm text-dim">If the TV is in the same room as the board, its speakers can howl through the phone&apos;s microphone. Turn the room sound down with the button in the corner.</p>
      </Message>
    );
  }
  return (
    <Device as="tv" {...props}>
      {(conn, view) => <Show conn={conn} view={view} />}
    </Device>
  );
}

function Show({ conn, view }: { conn: TournamentConnection; view: ConnectionView & { tournament: Tournament } }) {
  const t = view.tournament;
  useWakeLock();
  const [stream, setStream] = useState<MediaStream | null>(null);
  useEffect(() => watchCamera(conn, setStream), [conn]);

  const active = activeMatch(t);
  const game = active && asGame(t, active);
  const state = active && matchState(active);
  const live = game && state ? { game, state } : null;
  useCaller(live, true);
  const moment = useMoment(live);
  const [settings, setSettings] = useState(false);
  const [room, setRoom] = useState(0.8);
  const next = upNext(t)[0];
  const names = next && next.slots.map((s) => playerIn(t, s)?.name);

  const overview = <Overview t={t} wide={!stream} />;
  return (
    <main className="locked fixed inset-0 flex cursor-default flex-col gap-4 bg-ink p-4">
      <div className="grid min-h-0 flex-1 gap-4 portrait:grid-rows-[minmax(0,1fr)_minmax(0,1.2fr)] landscape:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <div className="relative min-h-0 min-w-0 overflow-hidden rounded-3xl">{stream ? <Picture stream={stream} volume={room} /> : overview}</div>
        <div className="min-h-0 min-w-0 overflow-hidden">
          {active && live ? (
            live.state.finished && live.state.winner !== null ? (
              <Winner label={`${active.name} won`} player={live.game.players[live.state.winner]} score={[...scoreBySlot(active)].sort((a, b) => b - a).join("–")} />
            ) : (
              <Board game={live.game} state={live.state} big />
            )
          ) : (
            <Between t={t}>{stream ? overview : null}</Between>
          )}
        </div>
      </div>

      <footer className="flex h-12 shrink-0 items-center gap-5 text-xl">
        <span className="font-display text-3xl font-extrabold tracking-tight">{t.name}</span>
        {active && (
          <span className="truncate text-dim">
            {active.name}. {gameTitle(active.game.mode, active.game.config as never)}, {gameDetail(active.game.mode, active.game.config as never).toLowerCase()}
          </span>
        )}
        {!view.connected && <Reconnecting />}
        {active && next && names && (
          <span className="ml-auto truncate">
            <span className="text-brass">Next</span> {names.join(" v ")}
          </span>
        )}
        <button type="button" onClick={() => setSettings(true)} className={`${active && next ? "" : "ml-auto"} h-11 shrink-0 rounded-xl px-3 text-base font-medium text-dim hover:bg-cabinet hover:text-chalk`}>
          Sound
        </button>
      </footer>

      {moment?.event && live && <Flash key={moment.key} event={moment.event} game={live.game} />}
      {moment?.goodDarts && <GoodDarts key={`${moment.key}:26`} player={moment.goodDarts} />}

      <Sheet open={settings} onClose={() => setSettings(false)} label="Sound">
        <div className="flex flex-col gap-8">
          <CallerControls />
          <label className="flex flex-col gap-3">
            <span className="font-display text-3xl font-bold">Room sound</span>
            <span className="text-dim">From the phone filming the board. Turn it down if the TV starts to howl.</span>
            <input type="range" min={0} max={100} step={5} value={Math.round(room * 100)} onChange={(e) => setRoom(Number(e.target.value) / 100)} className="h-8 w-full accent-[var(--color-brass)]" />
          </label>
          <button type="button" onClick={() => setSettings(false)} className="h-12 rounded-xl font-medium text-dim hover:text-chalk">
            Done
          </button>
        </div>
      </Sheet>
    </main>
  );
}

function Picture({ stream, volume }: { stream: MediaStream; volume: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.srcObject = stream;
    // Without a click on this page the browser may refuse sound; a silent picture beats none.
    video.play().catch(() => {
      video.muted = true;
      void video.play().catch(() => {});
    });
    return () => {
      video.srcObject = null;
    };
  }, [stream]);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    video.volume = volume;
    // Moving the slider is the click the browser was waiting for, if it had silenced the picture.
    video.muted = volume === 0;
  }, [volume]);
  return <video ref={ref} autoPlay playsInline aria-label="Board camera" className="absolute inset-0 h-full w-full bg-black object-contain" />;
}

/** The table while the league is on, then the ladder. */
function Overview({ t, wide }: { t: Tournament; wide: boolean }) {
  const leagueOn = t.settings.format === "league" || t.matches.some((m) => m.stage === "league" && !m.result);
  return leagueOn ? <LeagueTable t={t} big={wide} /> : <Ladder t={t} big={wide} />;
}

function Between({ t, children }: { t: Tournament; children: ReactNode }) {
  const winner = champion(t);
  if (winner) return <Winner label="Champion" player={winner} score={t.name} />;
  const next = upNext(t)[0];
  return (
    <div className="flex h-full flex-col gap-4">
      {next && (
        <div className="flex min-h-0 flex-1 flex-col justify-center gap-4 rounded-3xl bg-felt p-6">
          <span className="text-2xl text-brass">Next: {next.name.toLowerCase()}</span>
          {next.slots.map((s, i) => {
            const p = playerIn(t, s)!;
            return (
              <span key={i} className="flex min-w-0 items-center gap-4 font-display text-[clamp(2.5rem,7vh,5rem)] leading-tight font-extrabold">
                <Avatar name={p.name} color={p.color} url={p.avatarUrl} size={64} />
                <span className="truncate">{p.name}</span>
              </span>
            );
          })}
        </div>
      )}
      {children}
    </div>
  );
}

function Winner({ label, player, score }: { label: string; player: { name: string; color: string; avatarUrl?: string | null }; score: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 rounded-3xl bg-brass p-6 text-center text-ink">
      <span className="text-2xl font-semibold">{label}</span>
      <Avatar name={player.name} color={player.color} url={player.avatarUrl} size={120} />
      <span className="max-w-full font-display text-[clamp(3rem,10vh,7rem)] leading-none font-extrabold break-words">{player.name}</span>
      <span className="font-display text-4xl font-bold">{score}</span>
    </div>
  );
}
