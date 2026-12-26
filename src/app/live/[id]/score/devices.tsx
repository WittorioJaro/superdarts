"use client";

import { useState } from "react";
import { renderSVG } from "uqr";
import { CamIcon } from "@/components/room-video";
import { Segmented, Sheet } from "@/components/ui";
import type { ConnectionView } from "@/lib/tournament/connection";
import type { Tournament } from "@/lib/tournament/types";

/** Camera and TV: whether they're on, and the links that put them there. */
export function DevicesButton({
  view,
  alsoCall,
  onAlsoCall,
}: {
  view: ConnectionView & { tournament: Tournament };
  alsoCall: boolean;
  onAlsoCall: (on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const camera = view.peers.some((p) => p.as === "camera");
  const tv = view.peers.some((p) => p.as === "tv");
  const dot = (on: boolean) => <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${on ? "bg-treble" : "bg-wire"}`} />;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Devices. Camera ${camera ? "on" : "off"}, TV ${tv ? "on" : "off"}`}
        className="flex h-12 items-center gap-2 rounded-xl bg-cabinet px-3 font-medium hover:bg-felt"
      >
        <CamIcon off={!camera} />
        {dot(camera)}
        <span>TV</span>
        {dot(tv)}
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} label="Camera and TV">
        {open && (
          <div className="flex max-h-[80vh] flex-col gap-5 overflow-y-auto">
            <h2 className="font-display text-3xl font-bold">Camera and TV</h2>
            <div className="grid gap-5 sm:grid-cols-2">
              <DeviceLink title="Board camera" on={camera} hint="Scan with the phone that films the board." path={view.links && `/live/${view.tournament.id}/camera#${view.links.camera}`} />
              <DeviceLink title="TV" on={tv} hint="Open on the computer that's connected to the TV." path={view.links && `/live/${view.tournament.id}/tv#${view.links.tv}`} />
            </div>
            <p className="text-sm text-dim">Put the phone and the TV&apos;s computer on the same Wi-Fi. The picture goes straight from one to the other.</p>
            <Segmented
              label="While the TV is on, calls come from"
              value={alsoCall ? "both" : "tv"}
              onChange={(v) => onAlsoCall(v === "both")}
              options={[
                { value: "tv", label: "The TV" },
                { value: "both", label: "The TV and this iPad" },
              ]}
            />
            <button type="button" onClick={() => setOpen(false)} className="h-12 w-full shrink-0 rounded-xl font-medium text-dim hover:text-chalk">
              Done
            </button>
          </div>
        )}
      </Sheet>
    </>
  );
}

function DeviceLink({ title, hint, on, path }: { title: string; hint: string; on: boolean; path: string | null }) {
  const [copied, setCopied] = useState(false);
  const [byHand, setByHand] = useState(false);
  const link = path && `${window.location.origin}${path}`;
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return setByHand(true); // Older iPadOS, or no permission: show the link instead.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }
  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-ink p-4">
      <h3 className="flex items-center justify-between text-lg font-semibold">
        {title}
        <span className={on ? "text-treble" : "text-dim"}>{on ? "On" : "Off"}</span>
      </h3>
      {link ? (
        // uqr returns a self-contained SVG for the link we just made.
        <div aria-label={`QR code, ${title}`} role="img" className="mx-auto h-44 w-44 rounded-xl bg-chalk p-2 text-ink [&>svg]:h-full [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: renderSVG(link, { border: 1 }) }} />
      ) : (
        <p className="text-dim">Waiting for the tournament server…</p>
      )}
      <p className="text-sm text-dim">{hint}</p>
      {link &&
        (byHand ? (
          <input readOnly autoFocus value={link} aria-label={`Link, ${title}`} onFocus={(e) => e.target.select()} className="h-11 rounded-xl bg-felt px-3 text-base" />
        ) : (
          <button type="button" onClick={() => void copy(link)} className="h-11 rounded-xl bg-felt font-semibold hover:bg-wire">
            {copied ? "Copied" : "Copy link"}
          </button>
        ))}
    </div>
  );
}
