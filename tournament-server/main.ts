import { createTournamentServer } from "./server";

const { TOURNAMENT_SECRET, DATA_DIR = "./data", PORT = "8790", HOST = "127.0.0.1", ICE_SERVERS } = process.env;
if (!TOURNAMENT_SECRET) {
  console.error("Set TOURNAMENT_SECRET, the same value as in the Superdarts app.");
  process.exit(1);
}

const server = createTournamentServer({
  secret: TOURNAMENT_SECRET,
  dataDir: DATA_DIR,
  ice: ICE_SERVERS ? (JSON.parse(ICE_SERVERS) as RTCIceServer[]) : undefined,
});
server.http.listen(Number(PORT), HOST, () => console.log(`Tournament server on ${HOST}:${PORT}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void server.close().then(() => process.exit(0)));
