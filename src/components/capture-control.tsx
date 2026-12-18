"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { renderSVG } from "uqr";
import { useMe } from "@/components/me";
import { CamIcon } from "@/components/room-video";
import { Sheet } from "@/components/ui";
import type { AnyState } from "@/lib/darts/modes";
import type { ActiveGame } from "@/lib/game-store";
import {
  type ActiveCaptureSession,
  type SessionStatus,
  buildCaptureQrUrl,
  drainVisitOutbox,
  enqueueVisitOutbox,
  mlApi,
  saveActiveCaptureSession,
  useActiveCaptureSession,
  useMlConfig,
} from "@/lib/ml-client";

const ANGLE_TAGS = ["front", "front-high", "side-left", "side-right", "low"] as const;
const LIGHTING_TAGS = ["daylight", "evening", "ring-light", "dim"] as const;

type GamePlayerWithBot = ActiveGame["players"][number] & { bot?: unknown };

function turnFingerprint(turn: AnyState["turns"][number]): string {
  return `${turn.player}:${turn.bust ? 1 : 0}:${turn.checkout ? 1 : 0}:${turn.darts.map((d) => `${d.s}x${d.m}:${d.v?.total ?? ""}`).join(",")}`;
}

/**
 * Syncs closed turns (and undos) from a local/practice game to the active homeserver capture session.
 * Respects `session.onlyMine` so friends' visits in local matches never pollute the dataset.
 */
export function useCaptureVisitSync(game: ActiveGame, state: AnyState, enabled: boolean) {
  const cfg = useMlConfig();
  const session = useActiveCaptureSession();
  const me = useMe();

  // Tracks `${sessionId}:${gameId}` -> Map<turnIndex, fingerprint> already sent or skipped as pre-existing.
  const syncedKeyRef = useRef<string>("");
  const syncedTurnsRef = useRef<Map<number, string>>(new Map());

  const closedCount = state.open === null ? state.turns.length : state.open;

  useEffect(() => {
    if (!enabled || !cfg.enabled || !session) return;

    const scopeKey = `${session.id}:${game.id}`;
    // When attaching a session mid-game, baseline already-closed turns so we only label new throws.
    if (syncedKeyRef.current !== scopeKey) {
      syncedKeyRef.current = scopeKey;
      const baseline = new Map<number, string>();
      for (let i = 0; i < closedCount; i++) {
        baseline.set(i, turnFingerprint(state.turns[i]));
      }
      syncedTurnsRef.current = baseline;
      return;
    }

    const synced = syncedTurnsRef.current;
    let enqueued = false;

    // 1. Reconcile undos: any previously synced turn index >= closedCount was undone.
    for (const prevIdx of Array.from(synced.keys())) {
      if (prevIdx >= closedCount) {
        synced.delete(prevIdx);
        enqueueVisitOutbox({
          kind: "delete",
          sessionId: session.id,
          gameId: game.id,
          turnIndex: prevIdx,
        });
        enqueued = true;
      }
    }

    // 2. Submit newly closed (or modified-after-undo) human turns strictly in order.
    // Even when `onlyMine` excludes another human player, we STILL submit their visit with
    // `exclude_from_training: true` so the server consumes their physical camera capture in FIFO
    // order instead of shifting your next label onto their darts.
    for (let i = 0; i < closedCount; i++) {
      const turn = state.turns[i];
      const fp = turnFingerprint(turn);
      if (synced.get(i) === fp) continue;
      synced.set(i, fp);

      const player = game.players[turn.player] as GamePlayerWithBot | undefined;
      if (!player || player.bot) continue;

      // Fail safe when `onlyMine` is true and `me` hasn't loaded: exclude instead of silently labeling.
      const excludeFromTraining = session.onlyMine && (!me || player.id !== me.id);
      const isTotalEntry = turn.darts.some((d) => Boolean(d.v));
      const darts = turn.darts.map((d) => ({ s: d.s, m: d.m }));
      enqueueVisitOutbox({
        kind: "submit",
        sessionId: session.id,
        body: {
          game_id: game.id,
          turn_index: i,
          player_id: player.id,
          darts,
          is_bust: turn.bust,
          is_checkout: turn.checkout,
          is_total_entry: isTotalEntry,
          exclude_from_training: excludeFromTraining,
        },
      });
      enqueued = true;
    }

    if (enqueued) {
      void drainVisitOutbox(cfg);
    }
  }, [cfg, session, enabled, game.id, game.players, state.turns, closedCount, me]);

  // Periodically retry any outbox items that hit a transient Wi-Fi/Tailscale blip.
  useEffect(() => {
    if (!enabled || !cfg.enabled || !session) return;
    void drainVisitOutbox(cfg);
    const id = window.setInterval(() => void drainVisitOutbox(cfg), 4000);
    return () => window.clearInterval(id);
  }, [cfg, session, enabled]);
}

/**
 * Compact header button + QR pairing sheet for collecting ML training data during local games.
 * Hidden completely when the homeserver ML integration is not configured on this device.
 */
export function CaptureControl({ game, state, disabled }: { game: ActiveGame; state: AnyState; disabled?: boolean }) {
  const cfg = useMlConfig();
  const session = useActiveCaptureSession();
  const me = useMe();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SessionStatus | null>(null);
  const [angleTag, setAngleTag] = useState<string>("front");
  const [lightingTag, setLightingTag] = useState<string>("daylight");
  const [onlyMine, setOnlyMine] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useCaptureVisitSync(game, state, !disabled);

  const pollStatus = useCallback(async () => {
    if (!cfg.enabled || !session) return;
    try {
      const s = await mlApi.sessionStatus(cfg.url, session.id, { apiKey: cfg.apiKey });
      setStatus(s);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't reach homeserver.");
    }
  }, [cfg, session]);

  useEffect(() => {
    if (!cfg.enabled || !session) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStatus(null);
      return;
    }
    void pollStatus();
    const id = window.setInterval(() => void pollStatus(), open ? 2500 : 8000);
    return () => window.clearInterval(id);
  }, [cfg.enabled, session, open, pollStatus]);

  const qrLink = useMemo(() => {
    if (!session || !cfg.url || typeof window === "undefined") return null;
    return buildCaptureQrUrl(window.location.origin, cfg.url, session.id, session.token);
  }, [session, cfg.url]);

  if (disabled || !cfg.enabled) return null;

  async function startSession() {
    setBusy(true);
    setError(null);
    try {
      const res = await mlApi.createSession(cfg, {
        player_id: me?.id,
        player_name: me?.name,
        game_mode: game.mode,
        angle_tag: angleTag,
        lighting_tag: lightingTag,
      });
      const next: ActiveCaptureSession = {
        id: res.id,
        token: res.token,
        onlyMine,
        angleTag,
        lightingTag,
        createdAt: res.created_at,
      };
      saveActiveCaptureSession(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't create capture session.");
    } finally {
      setBusy(false);
    }
  }

  async function stopSession() {
    if (!session) return;
    setBusy(true);
    try {
      await mlApi.endSession(cfg, session.id).catch(() => {});
      saveActiveCaptureSession(null);
      setStatus(null);
    } finally {
      setBusy(false);
    }
  }

  async function discardLast() {
    if (!session) return;
    setBusy(true);
    try {
      await mlApi.discardLastCapture(cfg.url, session.id, { apiKey: cfg.apiKey });
      await pollStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't discard capture.");
    } finally {
      setBusy(false);
    }
  }

  function toggleOnlyMine(nextVal: boolean) {
    setOnlyMine(nextVal);
    if (session) {
      saveActiveCaptureSession({ ...session, onlyMine: nextVal });
    }
  }

  const connected = Boolean(session && status?.phone_connected);
  const calibrated = Boolean(session && status?.calibrated);
  const paired = status?.counts.paired ?? 0;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={session ? `Dataset capture active (${paired} paired)` : "Dataset capture camera"}
        className={`flex h-12 shrink-0 items-center gap-2 rounded-xl px-3 font-medium transition ${
          connected && calibrated
            ? "bg-treble/20 text-treble"
            : session
              ? "bg-brass/20 text-brass"
              : "text-dim hover:bg-cabinet hover:text-chalk"
        }`}
      >
        <CamIcon off={!session} />
        <span className="hidden text-sm sm:inline">
          {session ? (connected ? (calibrated ? `${paired} ✓` : "Calibrate") : "Scan QR") : "Capture"}
        </span>
      </button>

      <Sheet open={open} onClose={() => setOpen(false)} label="Dataset capture">
        <div className="flex flex-col gap-4">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="font-display text-3xl font-bold">Dataset capture</h2>
            <Link href="/settings/ml" className="text-sm font-medium text-dim hover:text-chalk">
              Progress →
            </Link>
          </div>

          {!session ? (
            <>
              <p className="text-sm text-dim">
                Point your phone at the board to automatically collect calibrated training visits while you play normally.
              </p>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold tracking-wide text-dim uppercase">Camera angle tag</span>
                <div className="flex flex-wrap gap-1.5">
                  {ANGLE_TAGS.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setAngleTag(tag)}
                      className={`h-9 rounded-xl px-3 text-sm font-semibold transition ${
                        angleTag === tag ? "bg-chalk text-ink" : "bg-ink text-dim hover:text-chalk"
                      }`}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold tracking-wide text-dim uppercase">Lighting tag</span>
                <div className="flex flex-wrap gap-1.5">
                  {LIGHTING_TAGS.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setLightingTag(tag)}
                      className={`h-9 rounded-xl px-3 text-sm font-semibold transition ${
                        lightingTag === tag ? "bg-chalk text-ink" : "bg-ink text-dim hover:text-chalk"
                      }`}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-2xl bg-ink px-4 py-3">
                <div>
                  <div className="font-semibold">Only label my visits</div>
                  <div className="text-xs text-dim">Ignores friends &amp; guests so noisy bust taps stay out of your dataset.</div>
                </div>
                <input
                  type="checkbox"
                  checked={onlyMine}
                  onChange={(e) => toggleOnlyMine(e.target.checked)}
                  className="h-5 w-5 accent-treble"
                />
              </label>

              {error && (
                <p role="alert" className="text-sm text-double">
                  {error}
                </p>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => void startSession()}
                className="h-14 rounded-2xl bg-treble font-display text-xl font-bold text-ink transition active:scale-[0.99] disabled:opacity-50"
              >
                {busy ? "Starting…" : "Create capture QR code"}
              </button>
            </>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-2xl bg-ink p-3">
                  <div className="font-display text-2xl font-bold tabular-nums text-treble">{paired}</div>
                  <div className="text-xs text-dim">Paired</div>
                </div>
                <div className="rounded-2xl bg-ink p-3">
                  <div className="font-display text-2xl font-bold tabular-nums">
                    {(status?.counts.awaiting_label ?? 0) + (status?.counts.awaiting_capture ?? 0)}
                  </div>
                  <div className="text-xs text-dim">Waiting</div>
                </div>
                <div className="rounded-2xl bg-ink p-3">
                  <div className="font-display text-2xl font-bold tabular-nums text-brass">
                    {status && status.shadow.evaluated > 0
                      ? `${Math.round((status.shadow.exact / status.shadow.evaluated) * 100)}%`
                      : "–"}
                  </div>
                  <div className="text-xs text-dim">Shadow acc</div>
                </div>
              </div>

              {!connected && qrLink ? (
                <div className="grid items-center gap-4 sm:grid-cols-[auto_1fr]">
                  <div className="mx-auto flex h-48 w-48 items-center justify-center rounded-2xl bg-chalk p-2.5 text-ink">
                    <div
                      aria-label="Capture camera QR code"
                      role="img"
                      className="h-full w-full [&>svg]:h-full [&>svg]:w-full"
                      dangerouslySetInnerHTML={{ __html: renderSVG(qrLink, { border: 1 }) }}
                    />
                  </div>
                  <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm text-dim">
                    <li>Make sure Tailscale is on on your phone.</li>
                    <li>Scan the QR code and zoom/pick lens to frame the board.</li>
                    <li>Tap <strong className="text-chalk">Auto-calibrate &amp; start</strong>, then play normally.</li>
                  </ol>
                </div>
              ) : (
                <div className="rounded-2xl bg-ink p-4 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-treble">Phone connected</span>
                    <span className="text-dim">
                      {calibrated
                        ? `Calibrated (${Math.round((status?.calibration?.confidence ?? 0) * 100)}%)`
                        : "Tap Calibrate on phone"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-dim">
                    {session.angleTag} · {session.lightingTag} · {session.onlyMine ? "Your visits only" : "All human players"} · works whether you score before or after pulling darts.
                  </p>
                </div>
              )}

              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-2xl bg-ink px-4 py-2.5 text-sm">
                <span className="font-medium">Only label my visits</span>
                <input
                  type="checkbox"
                  checked={session.onlyMine}
                  onChange={(e) => toggleOnlyMine(e.target.checked)}
                  className="h-5 w-5 accent-treble"
                />
              </label>

              {error && (
                <p role="alert" className="text-sm text-double">
                  {error}
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                {qrLink && (
                  <button
                    type="button"
                    onClick={() =>
                      void navigator.clipboard.writeText(qrLink).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      })
                    }
                    className="h-11 flex-1 rounded-xl bg-felt px-3 text-sm font-semibold hover:bg-wire"
                  >
                    {copied ? "Copied link" : "Copy link"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void discardLast()}
                  className="h-11 rounded-xl bg-felt px-4 text-sm font-semibold text-brass hover:bg-wire disabled:opacity-50"
                >
                  Discard last
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void stopSession()}
                  className="h-11 rounded-xl bg-double px-4 text-sm font-semibold disabled:opacity-50"
                >
                  End session
                </button>
              </div>
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}
