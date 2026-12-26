import type { Metadata } from "next";
import { PageShell } from "@/components/page-shell";
import { getCurrentPlayer } from "@/lib/auth";
import { listPlayers } from "@/lib/queries";
import { listTournaments } from "@/lib/tournament/server-api";
import { TournamentList } from "./tournament-list";
import { TournamentSetup } from "./tournament-setup";

export const metadata: Metadata = { title: "Tournament" };

export default async function TournamentPage() {
  const me = await getCurrentPlayer();
  const [all, mine] = await Promise.all([listPlayers(), listTournaments(me.id)]);
  const players = [...all.filter((p) => p.id === me.id), ...all.filter((p) => p.id !== me.id)];

  return (
    <PageShell title="Tournament" subtitle={<p className="text-lg text-dim">One board, a scoring iPad, a phone on the board and the whole thing live on the TV.</p>}>
      {mine.ok ? (
        <>
          <TournamentList tournaments={mine.data} />
          <TournamentSetup players={players} meId={me.id} />
        </>
      ) : (
        <p role="alert" className="rounded-2xl bg-cabinet p-5 text-lg">
          {mine.error}
        </p>
      )}
    </PageShell>
  );
}
