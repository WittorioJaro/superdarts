"use client";

import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { Board, Flash } from "@/app/play/counter";
import { CallerControls } from "@/components/caller-settings";
import { GoodDarts } from "@/components/good-darts";
import { SideAvatar } from "@/components/side";
import { Avatar, Sheet } from "@/components/ui";
import type { StateMap } from "@/lib/darts/modes";
import type { X01Config } from "@/lib/darts/modes/x01";
import { throwerOf } from "@/lib/darts/sides";
import type { GamePlayer } from "@/lib/game-store";
import type { ConnectionView, TournamentConnection } from "@/lib/tournament/connection";
import { activeMatch, asGame, champion, matchState, playerIn, scoreBySlot, upNext } from "@/lib/tournament/engine";
import { watchCamera } from "@/lib/tournament/media";
import type { Tournament } from "@/lib/tournament/types";
import { useWakeLock } from "@/lib/use-wake-lock";
import { Device, type DeviceProps, Message, Reconnecting } from "../device";
import { Ladder, LeagueTable } from "../overview";
import { type Live, useCaller, useMoment } from "../use-live-match";
import { Facts } from "./facts";
import { LiveBoard } from "./live-board";
import { Scoreboard, History, decider, visitsOf } from "./scoreboard";
import "./tv.css";

/** The show: the cameras with the room's sound, the score, and the caller. Nobody touches it once it's running. */
export function Tv(props: DeviceProps) {
  const [started, setStarted] = useState(false);
  // Browsers only allow sound and full screen after a click, so it starts with one.
  if (!started) {
    return (
      <Message logo={props.logo} title="Tournament on the TV" body="Drag this window to the TV first. It shows the cameras and plays the sound of the room and the caller.">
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

/** Whether the match on the board began while this screen was watching, or hadn't had a dart yet when it opened. */
function useFreshMatch(id: string, darts: number, finished: boolean) {
  const [seen, setSeen] = useState({ id, fresh: darts === 0 });
  if (seen.id !== id) setSeen({ id, fresh: darts === 0 });
  // Taking back the winning dart returns to a match that has long begun.
  else if (seen.fresh && finished) setSeen({ id, fresh: false });
  return seen.id === id && seen.fresh;
}

function Show({ conn, view }: { conn: TournamentConnection; view: ConnectionView & { tournament: Tournament } }) {
  const t = view.tournament;
  useWakeLock();
  const [board, setBoard] = useState<MediaStream | null>(null);
  const [player, setPlayer] = useState<MediaStream | null>(null);
  useEffect(() => watchCamera(conn, "board", setBoard), [conn]);
  useEffect(() => watchCamera(conn, "player", setPlayer), [conn]);

  const active = activeMatch(t);
  const game = active && asGame(t, active);
  const state = active && matchState(active);
  const live = game && state ? { game, state } : null;
  useCaller(live, true);
  const moment = useMoment(live);
  const fresh = useFreshMatch(active?.id ?? "", active?.darts.length ?? 0, !!state?.finished);
  const [settings, setSettings] = useState(false);
  const [room, setRoom] = useState(0.8);

  const playing = live && !live.state.finished ? live : null;
  const x01 = playing?.game.mode === "x01" ? { state: playing.state as StateMap["x01"], config: playing.game.config as X01Config } : null;
  const cameras = Number(!!board) + Number(!!player);
  const color = live ? live.game.players[live.state.winner ?? live.state.current].color : "var(--color-treble)";
  const tense = x01 && decider(x01.state, x01.config);
  // Whoever is walking up gets more of the picture, then the board does while the darts fly.
  const visitOpen = !!playing && playing.state.open !== null;
  // Whole visits typed in as a total have no darts to draw.
  const drawable = !!playing && !playing.game.darts.some((d) => d.v);
  const tile = `tv-tile ${tense ? "tv-tense" : ""} relative min-h-0 min-w-0 basis-0 overflow-hidden rounded-[calc(var(--u)*2.5)]`;

  return (
    <main className={`tv-show locked fixed inset-0 flex cursor-default flex-col gap-[calc(var(--u)*1.6)] overflow-hidden p-[calc(var(--u)*1.8)]`} style={{ "--c": color } as CSSProperties}>
      <div aria-hidden className="tv-glow" />

      <header className="relative grid shrink-0 grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-[calc(var(--u)*2)] text-[calc(var(--u)*2.8)]">
        <span className="flex min-w-0 items-center gap-[calc(var(--u)*1.4)]">
          {active && (
            <span className="flex shrink-0 items-center gap-[var(--u)] rounded-full bg-double px-[calc(var(--u)*1.6)] font-display font-bold">
              <span aria-hidden className={`tv-live h-[calc(var(--u)*1.3)] w-[calc(var(--u)*1.3)] rounded-full bg-chalk`} />
              Live
            </span>
          )}
          {live && <span className="truncate font-display font-semibold">{[active!.name, legOf(live)].filter(Boolean).join(", ")}</span>}
          {!view.connected && <Reconnecting />}
        </span>
        <h1 className="truncate text-center font-display text-[calc(var(--u)*6.5)] leading-[1.15] font-extrabold tracking-tight">{t.name}</h1>
        <button type="button" onClick={() => setSettings(true)} className="justify-self-end rounded-xl px-3 py-1 text-[max(1rem,calc(var(--u)*2.2))] font-medium text-dim hover:bg-cabinet hover:text-chalk">
          Sound
        </button>
      </header>

      {/* The pictures stay put in the tree when the layout around them changes, or they'd go black for a moment. */}
      <div className={`relative flex min-h-0 flex-1 gap-[calc(var(--u)*1.6)] ${x01 ? "flex-col" : "portrait:flex-col"}`}>
        <div className={`relative flex min-h-0 min-w-0 gap-[calc(var(--u)*1.6)] portrait:flex-col ${x01 ? "flex-1" : "tv-stacked flex-[1.5] landscape:flex-col"}`}>
          {player && <Picture key="player" className={tile} label="Player camera" stream={player} volume={0} emphasis={visitOpen ? 1 : 1.25} />}
          {board && <Picture key="board" className={tile} label="Board camera" stream={board} volume={room} emphasis={visitOpen ? 1.25 : 1} whole />}
          {drawable && cameras < 2 && (
            <div key="drawn" className={`${tile} bg-cabinet/80`} style={{ flexGrow: 1 }}>
              <LiveBoard id={playing.game.id} state={playing.state} players={playing.game.players} />
            </div>
          )}
          {!cameras && (
            <div key="overview" className="min-h-0 min-w-0 basis-0 overflow-hidden" style={{ flexGrow: 1.3 }}>
              <Overview t={t} wide />
            </div>
          )}
          {x01 && moment && !moment.event && !moment.goodDarts && <VisitBanner key={moment.key} live={playing!} />}
        </div>

        {x01 ? (
          <Scoreboard id={playing!.game.id} state={x01.state} config={x01.config} players={playing!.game.players} />
        ) : (
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            {playing ? (
              <Cricket live={playing} />
            ) : active && live ? (
              <Winner label={`${active.name} won`} player={live.game.players[live.state.winner!]} score={[...scoreBySlot(active)].sort((a, b) => b - a).join("–")} />
            ) : (
              <Between t={t}>{cameras ? <Overview t={t} wide={false} /> : null}</Between>
            )}
          </div>
        )}
      </div>

      <footer className="relative flex h-[calc(var(--u)*4)] shrink-0 items-center text-[calc(var(--u)*2.8)] leading-tight">
        <Facts t={t} live={live} />
      </footer>

      {fresh && playing && <Intro key={playing.game.id} name={active!.name} players={playing.game.players} />}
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

/** Which leg this is, once there can be more than one. */
function legOf({ game, state }: NonNullable<Live>) {
  const config = game.config as { legs: number; sets?: number };
  if (state.finished || (config.legs === 1 && (config.sets ?? 1) === 1)) return "";
  if ("legInSet" in state) return `${(config.sets ?? 1) > 1 ? `set ${state.set + 1}, ` : ""}leg ${state.legInSet + 1}`;
  return `leg ${state.leg + 1}`;
}

/** Slides in over the pictures when a visit is over: who threw, and for how much. */
function VisitBanner({ live: { game, state } }: { live: NonNullable<Live> }) {
  const turn = state.turns.at(-1);
  if (!turn || state.open !== null) return null;
  const who = throwerOf(game.players[turn.player], state, turn.player, state.turns.length - 1);
  const ton = turn.points >= 100;
  return (
    <div
      className={`${ton ? "tv-ton" : "tv-banner"} pointer-events-none absolute bottom-[calc(var(--u)*3)] left-0 z-10 flex max-w-full items-center gap-[calc(var(--u)*2.5)] rounded-r-[calc(var(--u)*3)] py-[var(--u)] pr-[calc(var(--u)*4)] pl-[calc(var(--u)*3)] font-display leading-none font-extrabold shadow-2xl ${ton ? "bg-brass text-ink" : "bg-ink/90"}`}
    >
      <Avatar name={who.name} color={who.color} url={who.avatarUrl} size={64} />
      <span className="truncate text-[calc(var(--u)*6)] leading-[1.15]">{who.name}</span>
      <span className={ton ? "" : "text-brass"} style={{ fontSize: `calc(var(--u) * ${ton ? 16 : 11})` }}>
        {turn.points}
      </span>
    </div>
  );
}

/** Cricket keeps its table of marks, with everyone's last darts under it. */
function Cricket({ live: { game, state } }: { live: NonNullable<Live> }) {
  return (
    <div className="flex h-full flex-col gap-[calc(var(--u)*1.6)]">
      <div className="min-h-0 flex-1">
        <Board game={game} state={state} big />
      </div>
      {game.players.map((p, side) => (
        <div key={p.id} className="flex items-center gap-[calc(var(--u)*1.5)] rounded-[calc(var(--u)*2)] bg-cabinet p-[var(--u)]">
          <SideAvatar player={p} size={40} />
          <div className="min-w-0 flex-1">
            <History visits={visitsOf(state, side).slice(0, 2)} x01={false} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Both names, full screen, before the first dart. */
function Intro({ name, players }: { name: string; players: GamePlayer[] }) {
  return (
    <div aria-hidden className={`tv-intro pointer-events-none fixed inset-0 z-20 flex flex-col overflow-hidden`}>
      {players.map((p, i) => (
        <div key={p.id} className={`${i ? "tv-from-right" : "tv-from-left"} flex flex-1 items-center gap-[calc(var(--u)*4)] px-[calc(var(--u)*8)] text-ink ${i ? "flex-row-reverse" : ""}`} style={{ background: p.color }}>
          {/* Dark behind it, or a player in the same colour as the half would vanish into it. */}
          <span className="shrink-0 rounded-full bg-ink p-[var(--u)]">
            <SideAvatar player={p} size={130} />
          </span>
          <span className="min-w-0 truncate font-display leading-[1.15] font-extrabold tracking-tight" style={{ fontSize: `calc(var(--u) * ${p.name.length > 16 ? 12 : 18})` }}>{p.name}</span>
        </div>
      ))}
      <div className="absolute inset-0 flex items-center justify-center">
        <span className={`tv-versus rounded-[calc(var(--u)*3)] bg-ink px-[calc(var(--u)*5)] py-[calc(var(--u)*1.5)] text-center font-display leading-none font-extrabold`}>
          <span className="block text-[calc(var(--u)*11)] text-brass">vs</span>
          <span className="block text-[calc(var(--u)*3.4)] leading-[1.3]">{name}</span>
        </span>
      </div>
    </div>
  );
}

function Picture({ stream, volume, label, className, emphasis, whole = false }: { stream: MediaStream; volume: number; label: string; className: string; emphasis: number; /** Never crop it. */ whole?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [aspect, setAspect] = useState(16 / 9);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    // A phone turned on its side changes the picture's shape halfway through.
    const measure = () => video.videoHeight && setAspect(video.videoWidth / video.videoHeight);
    video.addEventListener("resize", measure);
    video.addEventListener("loadedmetadata", measure);
    video.srcObject = stream;
    // Without a click on this page the browser may refuse sound; a silent picture beats none.
    video.play().catch(() => {
      video.muted = true;
      void video.play().catch(() => {});
    });
    return () => {
      video.removeEventListener("resize", measure);
      video.removeEventListener("loadedmetadata", measure);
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
  // Side by side, each gets as much width as its shape needs. Stacked, they share the height.
  return (
    <div className={`${className} tv-picture bg-black`} style={{ "--across": aspect * emphasis, "--down": emphasis } as CSSProperties}>
      <video ref={ref} autoPlay playsInline aria-label={label} className={`absolute inset-0 h-full w-full ${whole ? "object-contain" : "object-cover"}`} />
    </div>
  );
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
                <SideAvatar player={p} size={64} />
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

const CONFETTI = Array.from({ length: 60 }, (_, i) => ({
  left: `${(i * 61.8) % 100}%`,
  background: ["#e23b3b", "#22a45d", "#f2efe4", "#5aa9e6", "#c77dff"][i % 5],
  animationDuration: `${3 + ((i * 7) % 10) / 4}s`,
  animationDelay: `${-((i * 13) % 40) / 10}s`,
}));

function Winner({ label, player, score }: { label: string; player: GamePlayer; score: string }) {
  return (
    <div className="relative flex h-full flex-col items-center justify-center gap-5 overflow-hidden rounded-3xl bg-brass p-6 text-center text-ink">
      <div aria-hidden>
        {CONFETTI.map((style, i) => (
          <span key={i} className="tv-confetti" style={style} />
        ))}
      </div>
      <span className="relative text-2xl font-semibold">{label}</span>
      <span className="tv-trophy relative rounded-full bg-ink p-2">
        <SideAvatar player={player} size={120} />
      </span>
      <span className="relative max-w-full font-display text-[clamp(3rem,10vh,7rem)] leading-none font-extrabold break-words">{player.name}</span>
      <span className="relative font-display text-5xl font-bold">{score}</span>
    </div>
  );
}
