# Tournament server

The live half of tournament mode. It runs on your own machine, so an evening of tournaments uses none of Supabase's, Vercel's or LiveKit's free allowance.

```
scoring iPad ──┐                      ┌── TV computer
               ├── WebSocket, scores ─┤
camera phones ─┘   (this server)      │
      └────── picture and room sound ─┘   WebRTC, straight from phone to TV
```

- **Scores** go through this server. It saves every dart to disk before it answers, so a restart mid-match carries on from the last dart. Darts scored while it's unreachable wait on the iPad.
- **Video** never touches it. The server introduces each phone to the TV and the picture goes straight between them; on one Wi-Fi it doesn't leave the building. There can be two: one on the board, which also sends the room's sound, and one on the player.
- **Pairs** share a score and take turns, three darts each: A1, B1, A2, B2, and on through the match. Their matches count in the tournament but not in anyone's personal stats.
- **The caller** plays on the TV itself, from the same clips as the rest of the app.
- The app itself is used for loading pages, creating a tournament, and saving each finished match to the players' stats.

## Run it

```bash
cd tournament-server
echo "TOURNAMENT_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d --build
curl http://127.0.0.1:8790/health
```

It listens on `127.0.0.1:8790` only. Tournaments are JSON files in the `data` volume.

## Put it on the internet with a Cloudflare tunnel

Devices need to reach it over HTTPS. A tunnel does that without opening a port on your router.

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels** and create a tunnel of type *Cloudflared*.
2. Add a public hostname, e.g. `darts-live.example.com`, with the service `http://tournament:8790`.
3. Copy the tunnel's token into `.env` as `TUNNEL_TOKEN=…` and start it:

```bash
docker compose --profile tunnel up -d
```

Then give the app the address and the same secret, and redeploy it:

```
TOURNAMENT_URL=https://darts-live.example.com
TOURNAMENT_SECRET=<the value in .env>
```

## When the phone and the TV are on different networks

Most home networks still let them find each other. Some, such as many mobile and office networks, don't, and the TV then shows the table instead of the board. Set `ICE_SERVERS` in `.env` to a JSON list that includes a TURN server:

```
ICE_SERVERS=[{"urls":"stun:stun.cloudflare.com:3478"},{"urls":"turn:turn.example.com:3478","username":"…","credential":"…"}]
```

## Updating

Update this server before the app: an older one doesn't know about pairs or a second camera.

```bash
git pull && docker compose up -d --build
```

## Develop

```bash
TOURNAMENT_SECRET=local-secret-local-secret pnpm tournament:dev
pnpm test
```

Put `TOURNAMENT_URL=http://localhost:8790` and the same secret in the app's `.env.local`.
