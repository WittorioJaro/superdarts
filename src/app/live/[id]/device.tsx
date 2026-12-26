"use client";

import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { type ConnectionView, TournamentConnection } from "@/lib/tournament/connection";
import type { DeviceRole, Tournament } from "@/lib/tournament/types";

/** What every tournament screen gets from its page: which tournament, and where its server is. */
export type DeviceProps = { id: string; server: string | null; logo: ReactNode };

const onHash = (l: () => void) => {
  window.addEventListener("hashchange", l);
  return () => window.removeEventListener("hashchange", l);
};
/** The key after the #. Null on the server, which never sees it. */
export const useLinkKey = () => useSyncExternalStore(onHash, () => window.location.hash.slice(1), () => null);

/** Connects as this device and shows the screen once there's a tournament to show. */
export function Device({
  as,
  id,
  server,
  logo,
  children,
}: DeviceProps & { as: DeviceRole; children: (conn: TournamentConnection, view: ConnectionView & { tournament: Tournament }, key: string) => ReactNode }) {
  const key = useLinkKey();
  if (key === null) return <Message logo={logo} title="Connecting…" />;
  if (!server) return <Message logo={logo} title="Tournaments are off" body="This Superdarts server has no tournament server set up." />;
  if (!key) return <Message logo={logo} title="Part of the link is missing" body="Scan the QR code on the scoring screen again." />;
  return (
    <Connected key={`${id}#${key}`} as={as} id={id} server={server} linkKey={key} logo={logo}>
      {children}
    </Connected>
  );
}

function Connected({
  as,
  id,
  server,
  linkKey,
  logo,
  children,
}: {
  as: DeviceRole;
  id: string;
  server: string;
  linkKey: string;
  logo: ReactNode;
  children: (conn: TournamentConnection, view: ConnectionView & { tournament: Tournament }, key: string) => ReactNode;
}) {
  const [conn] = useState(() => new TournamentConnection({ url: server, id, key: linkKey, as }));
  const view = useSyncExternalStore(conn.subscribe, conn.getSnapshot, conn.getSnapshot);
  useEffect(() => conn.start(), [conn]);
  if (view.denied) return <Message logo={logo} title="Can't open this tournament" body={view.denied} />;
  if (!view.tournament) return <Message logo={logo} title="Connecting…" body="Reaching the tournament server." />;
  return children(conn, { ...view, tournament: view.tournament }, linkKey);
}

export function Message({ logo, title, body, children }: { logo: ReactNode; title: string; body?: string; children?: ReactNode }) {
  return (
    <main className="safe-top safe-bottom flex flex-1 flex-col items-center justify-center gap-5 px-6 text-center">
      {logo}
      <h1 className="font-display text-4xl font-extrabold">{title}</h1>
      {body && <p className="max-w-md text-lg text-dim">{body}</p>}
      {children}
    </main>
  );
}

export function Reconnecting() {
  return <span className="rounded-full bg-double/20 px-3 py-1 text-sm font-semibold text-double">Reconnecting…</span>;
}
