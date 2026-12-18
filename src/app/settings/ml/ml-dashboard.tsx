"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { RINGS, SEGMENTS, labelPosition, wedgePath } from "@/lib/board-geometry";
import {
  DEFAULT_ML_SERVER_URL,
  type MlConfig,
  type MlDashboardData,
  type MlHealth,
  mlApi,
  saveMlConfig,
  useMlConfig,
} from "@/lib/ml-client";

const dateFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function MlDashboard() {
  const saved = useMlConfig();
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState<string | null>(null);
  const [enabledDraft, setEnabledDraft] = useState<boolean | null>(null);

  const urlInput = urlDraft ?? (saved.url || DEFAULT_ML_SERVER_URL);
  const apiKeyInput = apiKeyDraft ?? saved.apiKey;
  const enabledInput = enabledDraft ?? saved.enabled;

  const [health, setHealth] = useState<MlHealth | null>(null);
  const [data, setData] = useState<MlDashboardData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trainingBusy, setTrainingBusy] = useState(false);
  const [selectedBed, setSelectedBed] = useState<{ bed: string; count: number; target: number } | null>(null);

  const loadAll = useCallback(async (url: string, apiKey: string, silent = false) => {
    if (!url.trim()) return;
    if (!silent) setLoading(true);
    setError(null);
    try {
      const h = await mlApi.health(url);
      setHealth(h);
      const d = await mlApi.dashboard({ url, apiKey, enabled: true });
      setData(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't reach homeserver. Check Tailscale and API key.");
      setData(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!saved.enabled || !saved.url) return;
    let live = true;
    Promise.all([mlApi.health(saved.url), mlApi.dashboard({ url: saved.url, apiKey: saved.apiKey, enabled: true })])
      .then(([h, d]) => {
        if (!live) return;
        setHealth(h);
        setData(d);
        setError(null);
      })
      .catch((e) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : "Couldn't reach homeserver. Check Tailscale and API key.");
        setData(null);
      });
    return () => {
      live = false;
    };
  }, [saved.enabled, saved.url, saved.apiKey]);

  // Poll every 2.5s while a training run is queued or running on the GTX 1080.
  const hasRunningJob = Boolean(data?.training_runs.some((r) => r.status === "queued" || r.status === "running"));
  useEffect(() => {
    if (!hasRunningJob || !saved.url) return;
    const id = window.setInterval(() => void loadAll(saved.url, saved.apiKey, true), 2500);
    return () => window.clearInterval(id);
  }, [hasRunningJob, saved.url, saved.apiKey, loadAll]);

  async function saveAndConnect() {
    const next = { url: urlInput.trim(), apiKey: apiKeyInput.trim(), enabled: enabledInput };
    saveMlConfig(next);
    setUrlDraft(null);
    setApiKeyDraft(null);
    setEnabledDraft(null);
    if (next.url) {
      await loadAll(next.url, next.apiKey);
    }
  }

  async function triggerTraining() {
    if (!saved.url) return;
    setTrainingBusy(true);
    setError(null);
    try {
      await mlApi.startTraining(saved, 15);
      await loadAll(saved.url, saved.apiKey, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start training run.");
    } finally {
      setTrainingBusy(false);
    }
  }

  async function toggleAutoTrain(nextVal: boolean) {
    if (!saved.url) return;
    try {
      await mlApi.updateSettings(saved, { auto_train_milestones: nextVal });
      await loadAll(saved.url, saved.apiKey, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't update setting.");
    }
  }

  const milestonePct = useMemo(() => {
    if (!data) return 0;
    const { current_visits, prev_milestone, next_milestone } = data.milestone;
    if (next_milestone <= prev_milestone) return 100;
    return Math.min(100, Math.max(0, Math.round(((current_visits - prev_milestone) / (next_milestone - prev_milestone)) * 100)));
  }, [data]);

  return (
    <div className="flex flex-col gap-6">
      {/* 1. Homeserver Connection Card */}
      <section className="rounded-3xl bg-cabinet p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-2xl font-bold">Homeserver connection</h2>
            <p className="text-sm text-dim">Stored only on this device. Friends without Tailscale never see capture controls.</p>
          </div>
          {health && (
            <span className="flex items-center gap-2 rounded-full bg-treble/15 px-3.5 py-1.5 text-sm font-semibold text-treble">
              <span className="h-2 w-2 rounded-full bg-treble" />
              {health.cuda && health.gpu_name ? `${health.gpu_name} · CUDA` : "Connected · CPU"}
            </span>
          )}
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold tracking-wide text-dim uppercase">Tailscale HTTPS URL</span>
            <input
              type="url"
              value={urlInput}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder={DEFAULT_ML_SERVER_URL || "https://your-homeserver.ts.net:8445"}
              className="h-12 rounded-xl border border-wire bg-ink px-3.5 text-sm text-chalk focus:border-chalk focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold tracking-wide text-dim uppercase">API key</span>
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyDraft(e.target.value)}
              placeholder="From ~/superdarts-ml/.env"
              className="h-12 rounded-xl border border-wire bg-ink px-3.5 text-sm text-chalk focus:border-chalk focus:outline-none"
            />
          </label>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <label className="flex cursor-pointer items-center gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={enabledInput}
              onChange={(e) => setEnabledDraft(e.target.checked)}
              className="h-4 w-4 accent-treble"
            />
            <span>Show Capture camera button during local play &amp; practice</span>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => void saveAndConnect()}
              className="h-11 rounded-xl bg-chalk px-5 font-semibold text-ink transition active:scale-[0.98] disabled:opacity-50"
            >
              {loading ? "Checking…" : "Save & test"}
            </button>
          </div>
        </div>

        {error && (
          <p role="alert" className="mt-3 rounded-xl bg-double/20 px-4 py-2.5 text-sm text-double">
            {error}
          </p>
        )}
      </section>

      {data && (
        <>
          {/* 2. Headline Numbers */}
          <section aria-label="Dataset summary" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile label="Paired visits" value={String(data.totals.paired_visits)} note={`${data.totals.total_darts} labeled darts`} accent="treble" />
            <StatTile
              label="Board coverage"
              value={`${data.totals.covered_beds}/${data.totals.total_beds}`}
              note={`${data.totals.seen_beds} beds seen (goal ${data.milestone.bed_target}/bed)`}
            />
            <StatTile
              label="Shadow accuracy"
              value={data.shadow.visit_accuracy !== null ? `${Math.round(data.shadow.visit_accuracy * 100)}%` : "–"}
              note={
                data.shadow.evaluated_visits > 0
                  ? `${data.shadow.exact_visits}/${data.shadow.evaluated_visits} visits · ${data.shadow.active_model_id}`
                  : "Collect visits to evaluate live"
              }
              accent="brass"
            />
            <StatTile
              label="Storage"
              value={`${data.system.dataset_mb} MB`}
              note={`${data.system.disk_free_gb} GB free on homeserver`}
            />
          </section>

          {/* 3. Milestone & Training Bar */}
          <section className="rounded-3xl bg-cabinet p-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-2xl font-bold">Milestone training</h2>
                <p className="text-sm text-dim">
                  {data.milestone.current_visits} / {data.milestone.next_milestone} visits toward next milestone (
                  {data.milestone.milestones.join(", ")})
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-dim">
                  <input
                    type="checkbox"
                    checked={data.milestone.auto_train}
                    onChange={(e) => void toggleAutoTrain(e.target.checked)}
                    className="h-4 w-4 accent-treble"
                  />
                  <span>Auto-train on milestones</span>
                </label>
                <button
                  type="button"
                  disabled={trainingBusy || hasRunningJob || data.totals.total_darts < 6}
                  onClick={() => void triggerTraining()}
                  className="h-11 rounded-xl bg-treble px-5 font-semibold text-ink transition active:scale-[0.98] disabled:opacity-40"
                >
                  {hasRunningJob ? "Training on GPU…" : trainingBusy ? "Starting…" : "Train now"}
                </button>
              </div>
            </div>

            <div className="mt-4 h-3 overflow-hidden rounded-full bg-ink">
              <div className="h-full rounded-full bg-treble transition-all duration-500" style={{ width: `${milestonePct}%` }} />
            </div>

            {data.training_runs[0] && (data.training_runs[0].status === "running" || data.training_runs[0].status === "queued") && (
              <div className="mt-3 flex items-center justify-between rounded-2xl bg-ink px-4 py-3 text-sm">
                <span className="font-semibold text-brass">
                  Running on {data.training_runs[0].device ?? "homeserver"} — epoch {data.training_runs[0].current_epoch} /{" "}
                  {data.training_runs[0].epochs}
                </span>
                {data.training_runs[0].val_loss !== null && (
                  <span className="tabular-nums text-dim">val loss {data.training_runs[0].val_loss.toFixed(4)}</span>
                )}
              </div>
            )}
          </section>

          {/* 4. Board Coverage Heatmap + What's Missing */}
          <section className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
            <div className="rounded-3xl bg-cabinet p-6">
              <div className="flex items-baseline justify-between gap-2">
                <h2 className="font-display text-2xl font-bold">Board coverage</h2>
                <span className="text-xs text-dim">
                  {selectedBed ? `${selectedBed.bed}: ${selectedBed.count} / ${selectedBed.target}` : "Tap any bed for count"}
                </span>
              </div>
              <div className="mt-4">
                <CoverageBoard coverage={data.coverage} onSelect={setSelectedBed} />
              </div>
              <div className="mt-3 flex items-center justify-center gap-4 text-xs text-dim">
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded bg-ink ring-1 ring-wire" /> 0
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded bg-brass/70" /> Partial
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-3 rounded bg-treble" /> Target ({data.milestone.bed_target}+)
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-6">
              <div className="rounded-3xl bg-cabinet p-6">
                <h2 className="font-display text-2xl font-bold">What to collect next</h2>
                <div className="mt-4 flex flex-col gap-3">
                  {data.suggestions.length === 0 ? (
                    <p className="text-sm text-treble">Great coverage and diversity so far! Keep collecting stacked groupings and tough doubles.</p>
                  ) : (
                    data.suggestions.map((s) => (
                      <div key={s.id} className="rounded-2xl bg-ink p-4">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <div className="font-semibold">{s.title}</div>
                            <p className="mt-1 text-sm text-dim">{s.detail}</p>
                          </div>
                          <span
                            className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase ${
                              s.priority === "high"
                                ? "bg-double/25 text-double"
                                : s.priority === "medium"
                                  ? "bg-brass/20 text-brass"
                                  : "bg-felt text-dim"
                            }`}
                          >
                            {s.priority}
                          </span>
                        </div>
                        {s.action_href && s.action_label && (
                          <Link
                            href={s.action_href}
                            className="mt-3 inline-flex h-9 items-center rounded-xl bg-felt px-3.5 text-xs font-semibold text-chalk hover:bg-wire"
                          >
                            {s.action_label} →
                          </Link>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="rounded-3xl bg-cabinet p-6">
                <h2 className="font-display text-2xl font-bold">Dataset diversity</h2>
                <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
                  <div className="rounded-2xl bg-ink p-3.5">
                    <div className="text-xs font-semibold text-dim uppercase">Angles</div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {Object.keys(data.diversity.angles).length === 0 ? (
                        <span className="text-dim">None yet</span>
                      ) : (
                        Object.entries(data.diversity.angles).map(([k, n]) => (
                          <span key={k} className="rounded-lg bg-felt px-2 py-0.5 text-xs">
                            {k} ({n})
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="rounded-2xl bg-ink p-3.5">
                    <div className="text-xs font-semibold text-dim uppercase">Lighting</div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {Object.keys(data.diversity.lightings).length === 0 ? (
                        <span className="text-dim">None yet</span>
                      ) : (
                        Object.entries(data.diversity.lightings).map(([k, n]) => (
                          <span key={k} className="rounded-lg bg-felt px-2 py-0.5 text-xs">
                            {k} ({n})
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                </div>
                <p className="mt-3 text-xs text-dim">
                  Stacked groupings: <strong className="text-chalk">{data.totals.stacked_visits}</strong> · Busts:{" "}
                  <strong className="text-chalk">{data.totals.bust_visits}</strong> · Checkouts:{" "}
                  <strong className="text-chalk">{data.totals.checkout_visits}</strong> · Discarded:{" "}
                  <strong className="text-chalk">{data.totals.discarded_captures}</strong>
                </p>
              </div>
            </div>
          </section>

          {/* 5. Training Run History */}
          <section className="rounded-3xl bg-cabinet p-6">
            <h2 className="font-display text-2xl font-bold">Training runs</h2>
            {data.training_runs.length === 0 ? (
              <p className="mt-2 text-sm text-dim">
                No training runs yet. Collect at least 6 labeled darts (2 visits) and click Train now, or hit your first milestone.
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-wire text-xs text-dim uppercase">
                    <tr>
                      <th className="py-2 pr-4">When</th>
                      <th className="py-2 pr-4">Trigger</th>
                      <th className="py-2 pr-4">Status</th>
                      <th className="py-2 pr-4">Split</th>
                      <th className="py-2 pr-4">Tip err</th>
                      <th className="py-2 pr-4">Dart acc</th>
                      <th className="py-2">Visit acc</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-wire/50">
                    {data.training_runs.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2.5 pr-4 whitespace-nowrap text-dim">{dateFmt.format(new Date(r.created_at))}</td>
                        <td className="py-2.5 pr-4">
                          {r.trigger === "milestone" ? `Milestone (${r.milestone_visits})` : "Manual"}
                        </td>
                        <td className="py-2.5 pr-4">
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                              r.status === "completed"
                                ? "bg-treble/20 text-treble"
                                : r.status === "failed"
                                  ? "bg-double/25 text-double"
                                  : "bg-brass/20 text-brass"
                            }`}
                          >
                            {r.status === "running" ? `epoch ${r.current_epoch}/${r.epochs}` : r.status}
                          </span>
                          {r.error && <span className="ml-2 text-xs text-double">{r.error}</span>}
                        </td>
                        <td className="py-2.5 pr-4 text-xs text-dim">
                          {r.train_samples}/{r.val_samples} ({r.metrics?.split_mode === "session_holdout" ? "session holdout" : "visit split"})
                        </td>
                        <td className="py-2.5 pr-4 tabular-nums">{r.tip_error_mm !== null ? `${r.tip_error_mm} mm` : "–"}</td>
                        <td className="py-2.5 pr-4 tabular-nums">
                          {r.dart_accuracy !== null ? `${Math.round(r.dart_accuracy * 100)}%` : "–"}
                        </td>
                        <td className="py-2.5 font-semibold tabular-nums text-treble">
                          {r.visit_accuracy !== null ? `${Math.round(r.visit_accuracy * 100)}%` : "–"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 6. Shadow-Mode Miss Gallery */}
          {data.misses.length > 0 && (
            <section className="rounded-3xl bg-cabinet p-6">
              <h2 className="font-display text-2xl font-bold">Recent shadow-mode misses</h2>
              <p className="mt-1 text-sm text-dim">Visits where the active model disagreed with your manual score.</p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {data.misses.map((m) => (
                  <div key={m.visit_id} className="flex flex-col gap-2 rounded-2xl bg-ink p-3.5">
                    <div className="flex items-center justify-between text-xs text-dim">
                      <span>{dateFmt.format(new Date(m.created_at))}</span>
                      <span>
                        {m.angle_tag} · {m.lighting_tag}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-sm">
                      <span>
                        Actual: <strong className="text-treble">{m.actual.join(", ")}</strong>
                      </span>
                      <span>
                        Pred: <strong className="text-double">{m.predicted.join(", ") || "—"}</strong>
                      </span>
                    </div>
                    {m.crops.length > 0 && (
                      <div className="grid grid-cols-3 gap-1.5 pt-1">
                        {m.crops.slice(0, 3).map((crop) => (
                          <AuthCropImage
                            key={crop.index}
                            cfg={saved}
                            captureId={m.capture_id}
                            index={crop.index}
                            label={`Dart ${crop.dart_number}`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function AuthCropImage({
  cfg,
  captureId,
  index,
  label,
}: {
  cfg: MlConfig;
  captureId: string;
  index: number;
  label: string;
}) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    mlApi
      .fetchCropBlob(cfg, captureId, index, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {});
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [cfg, captureId, index]);

  if (!src) {
    return <div className="flex aspect-square w-full items-center justify-center rounded-lg bg-black/60 text-[10px] text-dim">{label}</div>;
  }

  return (
    <figure className="relative overflow-hidden rounded-lg bg-black">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={`${label} diff crop`} className="aspect-square w-full object-cover" loading="lazy" />
      <figcaption className="absolute right-1 bottom-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold text-chalk">
        {label}
      </figcaption>
    </figure>
  );
}

function StatTile({
  label,
  value,
  note,
  accent,
}: {
  label: string;
  value: string;
  note?: string;
  accent?: "treble" | "brass";
}) {
  return (
    <div className="flex flex-col rounded-3xl bg-cabinet p-5">
      <span className="text-xs font-semibold tracking-wide text-dim uppercase">{label}</span>
      <span
        className={`mt-1 font-display text-4xl font-extrabold tabular-nums ${
          accent === "treble" ? "text-treble" : accent === "brass" ? "text-brass" : "text-chalk"
        }`}
      >
        {value}
      </span>
      {note && <span className="mt-1 text-xs text-dim">{note}</span>}
    </div>
  );
}

function CoverageBoard({
  coverage,
  onSelect,
}: {
  coverage: { s: number; m: number; bed: string; count: number; target: number }[];
  onSelect: (b: { bed: string; count: number; target: number }) => void;
}) {
  const byKey = useMemo(() => {
    const map = new Map<string, { bed: string; count: number; target: number }>();
    for (const c of coverage) map.set(`${c.s}:${c.m}`, { bed: c.bed, count: c.count, target: c.target });
    return map;
  }, [coverage]);

  const fillFor = (s: number, m: number) => {
    const item = byKey.get(`${s}:${m}`);
    if (!item || item.count === 0) return "#101b16";
    const ratio = Math.min(1, item.count / Math.max(1, item.target));
    if (ratio >= 1) return "#22a45d";
    if (ratio >= 0.45) return `rgba(217, 169, 78, ${0.45 + ratio * 0.5})`;
    return `rgba(217, 169, 78, ${0.22 + ratio * 0.45})`;
  };

  const titleFor = (s: number, m: number) => {
    const item = byKey.get(`${s}:${m}`);
    return item ? `${item.bed}: ${item.count}/${item.target}` : "";
  };

  const clickFor = (s: number, m: number) => {
    const item = byKey.get(`${s}:${m}`);
    if (item) onSelect(item);
  };

  const size = 340;
  const c = size / 2;
  const R = 136;

  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="mx-auto h-auto w-full max-w-sm" role="img" aria-label="Dartboard dataset coverage map">
      <circle cx={c} cy={c} r={R + 24} fill="#0c1713" stroke="var(--color-wire)" strokeWidth={1.5} />
      {SEGMENTS.map((seg) => (
        <g key={seg.n}>
          <path
            d={wedgePath(c, c, R * RINGS.outerBull, R * RINGS.trebleIn, seg.a0, seg.a1)}
            fill={fillFor(seg.n, 1)}
            stroke="#1e342b"
            strokeWidth={0.9}
            className="cursor-pointer transition hover:opacity-80"
            onClick={() => clickFor(seg.n, 1)}
          >
            <title>{titleFor(seg.n, 1)}</title>
          </path>
          <path
            d={wedgePath(c, c, R * RINGS.trebleIn, R * RINGS.trebleOut, seg.a0, seg.a1)}
            fill={fillFor(seg.n, 3)}
            stroke="#1e342b"
            strokeWidth={0.9}
            className="cursor-pointer transition hover:opacity-80"
            onClick={() => clickFor(seg.n, 3)}
          >
            <title>{titleFor(seg.n, 3)}</title>
          </path>
          <path
            d={wedgePath(c, c, R * RINGS.trebleOut, R * RINGS.doubleIn, seg.a0, seg.a1)}
            fill={fillFor(seg.n, 1)}
            stroke="#1e342b"
            strokeWidth={0.9}
            className="cursor-pointer transition hover:opacity-80"
            onClick={() => clickFor(seg.n, 1)}
          >
            <title>{titleFor(seg.n, 1)}</title>
          </path>
          <path
            d={wedgePath(c, c, R * RINGS.doubleIn, R * RINGS.doubleOut, seg.a0, seg.a1)}
            fill={fillFor(seg.n, 2)}
            stroke="#1e342b"
            strokeWidth={0.9}
            className="cursor-pointer transition hover:opacity-80"
            onClick={() => clickFor(seg.n, 2)}
          >
            <title>{titleFor(seg.n, 2)}</title>
          </path>
          {(() => {
            const [lx, ly] = labelPosition(c, c, R + 13, seg.n);
            return (
              <text x={lx} y={ly} textAnchor="middle" dominantBaseline="central" className="fill-dim text-[10px] font-bold">
                {seg.n}
              </text>
            );
          })()}
        </g>
      ))}
      <circle
        cx={c}
        cy={c}
        r={R * RINGS.outerBull}
        fill={fillFor(25, 1)}
        stroke="#1e342b"
        strokeWidth={1}
        className="cursor-pointer"
        onClick={() => clickFor(25, 1)}
      >
        <title>{titleFor(25, 1)}</title>
      </circle>
      <circle
        cx={c}
        cy={c}
        r={R * RINGS.bull}
        fill={fillFor(25, 2)}
        stroke="#1e342b"
        strokeWidth={1}
        className="cursor-pointer"
        onClick={() => clickFor(25, 2)}
      >
        <title>{titleFor(25, 2)}</title>
      </circle>
    </svg>
  );
}
