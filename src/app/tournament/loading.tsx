import { PageShell } from "@/components/page-shell";
import { Bone } from "@/components/skeleton";

export default function Loading() {
  return (
    <PageShell title="Tournament" busy subtitle={<p className="text-lg text-dim">One board, a scoring iPad, a phone on the board and the whole thing live on the TV.</p>}>
      <div className="grid gap-8 lg:grid-cols-[1.1fr_1fr]">
        <Bone className="h-96 rounded-3xl" />
        <Bone className="h-96 rounded-3xl" delay={100} />
      </div>
    </PageShell>
  );
}
