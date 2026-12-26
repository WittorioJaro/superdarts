import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tournament, TournamentKeys } from "../src/lib/tournament/types";

export interface TournamentRecord {
  ownerId: string;
  keys: TournamentKeys;
  tournament: Tournament;
}

/**
 * One JSON file per tournament. Every change is on disk before anyone is told it happened, so a restart mid-match
 * carries on from the last dart. A file is replaced whole, so a crash can't leave half of one.
 */
export class Store {
  private records = new Map<string, TournamentRecord>();

  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as TournamentRecord;
        this.records.set(record.tournament.id, record);
      } catch (e) {
        // One bad file mustn't keep the other tournaments from starting.
        console.error(`Skipping ${file}:`, e);
      }
    }
  }

  get = (id: string) => this.records.get(id);
  ownedBy = (ownerId: string) => [...this.records.values()].filter((r) => r.ownerId === ownerId);

  save(record: TournamentRecord) {
    const path = this.path(record.tournament.id);
    writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    this.records.set(record.tournament.id, record);
  }

  remove(id: string) {
    rmSync(this.path(id), { force: true });
    this.records.delete(id);
  }

  /** Ids are made by this server, never taken from a request, so they're safe in a path. */
  private path = (id: string) => join(this.dir, `${id}.json`);
}
