# VSG Pong

A 3D tunnel Pong game that runs in the browser. Play against the CPU, climb the ranked ladder, or play friends online with a server browser and text chat.

The whole game is a single file, `pong.html`. There is nothing to build.

## Features

- **Vs CPU**: Easy, Medium, Hard and Demon difficulties.
- **Ranked**: an MMR ladder (Bronze → Demon) where the CPU gets tougher as you climb. Quitting mid-match counts as a loss.
- **Online play**: host a game and share a 5-letter code, or pick a game from the **server browser**.
- **Online now**: the menu lists who else has the game open and isn't in a match (in the menu, browsing games, or hosting), plus how many people are playing.
- **Text chat** during online games. You set your **name** the first time you play online, and it is saved. Change it any time with the ✏️ Name button.
- **Power-ups**: hit the ball through a floating **?** box to win one.
  - 🚀 Rocket: your next hit is super fast
  - 🤏 Shrink: the other player's paddle shrinks
  - 💪 Grow: your paddle grows
  - 🛡️ Shield: saves you from one miss
  - 🌑 Blackout: blinds the other player for a few seconds
- **Spin**: flick the mouse as you hit to curve the ball.
- **Customize**: paddle and ball skins.
- Works on phones and tablets (landscape is best). Tap **⛶ Fullscreen** to hide the browser bars; it also turns the screen to landscape where the phone allows it. iPhone Safari doesn't support fullscreen, so the button is hidden there (use *Add to Home Screen* instead).

## Controls

| Action | Mouse / keyboard | Touch |
| --- | --- | --- |
| Move paddle | Move the mouse | Drag anywhere |
| Curve the ball | Flick the mouse as you hit | Swipe fast as you hit |
| Serve / play again | Click or Space | Tap |
| Use power-up | Right-click or E | Double-tap |
| Chat (online) | Enter or T | 💬 button |
| Restart match | R | n/a |
| Menu | Esc | ☰ button |

## Project layout

```
pong.html                 the game (HTML + CSS + JS, no build step)
server/pong-api.js        small Node server: server-browser game list, who's online, relay logins
server/pong-api.service   systemd unit that keeps the server running
```

## How online play works

- **Gameplay is peer-to-peer.** Players connect directly to each other over WebRTC, using [PeerJS](https://peerjs.com/) and its free public server for the initial handshake. The host runs the game and the guest mirrors it.
- **The server browser** reads the list of public games from `server/pong-api.js` (`/api/games`). The browser updates itself every 3 seconds while it is open, and has a Refresh button. Hosts refresh their listing every few seconds, and a listing disappears 15 seconds after its host goes away.
- **Who's online.** Each open game tab sends a heartbeat to `pong-api.js` (`/api/online`) every 3 seconds with its name and what it's doing. Someone drops off the list 10 seconds after their tab closes or loses connection.
- **The relay (TURN).** Some networks, especially mobile data, block direct connections. The game then needs a relay. `pong-api.js` hands out short-lived logins for [Cloudflare's TURN service](https://developers.cloudflare.com/realtime/turn/) (`/api/ice`), so the secret key never reaches the browser. Without the relay, online games mostly work only between players on friendly networks.

You can open `pong.html` straight from disk to play CPU and Ranked games. Hosting and joining by code also work that way. The server browser and the relay only work when the page is served from a site that also runs `pong-api.js` at `/api/`.

## Hosting it (e.g. on a Raspberry Pi with nginx)

### 1. The game

Copy `pong.html` into your web folder as `index.html`:

```sh
sudo cp pong.html /var/www/pong/index.html
```

### 2. The API server

You need Node.js 12 or newer. `which node` should print `/usr/bin/node`. If it prints something else, update the path in the service file.

```sh
sudo mkdir -p /opt/pong-api
sudo cp server/pong-api.js /opt/pong-api/
sudo cp server/pong-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pong-api
curl http://127.0.0.1:8091/api/games     # should print []
```

The server only listens on `127.0.0.1:8091`, so it is reachable only through nginx.

### 3. nginx

Add this inside the site's `server { ... }` block:

```nginx
location /api/ {
    proxy_pass http://127.0.0.1:8091;
    proxy_set_header X-Real-IP $http_cf_connecting_ip;   # the player's real IP when behind Cloudflare
}
```

If the site is not behind Cloudflare, use `$remote_addr` instead. Then reload nginx:

```sh
sudo nginx -t && sudo systemctl reload nginx
```

### 4. The Cloudflare relay (optional, recommended)

1. In the Cloudflare dashboard, go to **Realtime → TURN Server → Create key**. Save the **Key ID** and **secret**. The secret is shown only once.
2. Go to **My Profile → API Tokens → Create custom token** and give it the **Account Analytics: Read** permission. The server uses this token to check how much relay data has been used.
3. Copy your **Account ID** from the dashboard overview.
4. Put the values in `/etc/pong-api.env`:

   ```sh
   CF_TURN_KEY_ID=...
   CF_TURN_API_TOKEN=...
   CF_ACCOUNT_ID=...
   CF_ANALYTICS_TOKEN=...
   # TURN_LIMIT_GB=900       # optional, see below
   ```

5. Lock the file down and restart the server:

   ```sh
   sudo chmod 600 /etc/pong-api.env
   sudo systemctl restart pong-api
   journalctl -u pong-api -n 20          # expect "Relay: on, capped at 900 GB per 31 days."
   curl http://127.0.0.1:8091/api/ice    # should include turn: addresses
   ```

Never commit `/etc/pong-api.env` or put these keys in `pong.html`.

#### Usage cap

Cloudflare's TURN service has **1,000 GB free per month**, then costs $0.05/GB. Cloudflare does not offer a spending cap, so `pong-api.js` enforces one itself:

- Every 5 minutes it checks relay usage for the last 31 days through Cloudflare's GraphQL analytics.
- Once usage reaches `TURN_LIMIT_GB` (default **900**), it revokes the current relay login, which cuts off relayed games immediately. After that it hands out direct-connection (STUN) settings only.
- The relay switches back on when usage drops under the limit.
- The relay is handed out only while usage is *known* to be under the limit. If the analytics settings are missing, or the check fails for over an hour, the relay stays off. To run without a cap, set `TURN_NO_CAP=1` (not recommended).

For scale, an hour of relayed play uses roughly 100 MB, and games that connect directly use no relay data at all.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | none | Cloudflare TURN key. Without it, the relay is off. |
| `CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN` | none | Usage checks for the cap. Without them, the relay is off. |
| `TURN_LIMIT_GB` | `900` | Relay data allowed per 31 days. |
| `TURN_NO_CAP` | unset | Set to `1` to run the relay with no cap. |
| `PORT` | `8091` | Port the API listens on (localhost only). |

## API

| Method | Path | Body / reply |
| --- | --- | --- |
| `GET` | `/api/games` | → `[{ code, name, full }]` |
| `POST` | `/api/games` | `{ code, name, full, key }`: list or refresh a game. `key` is a secret chosen by the host, so others can't change the listing. |
| `POST` | `/api/games/remove` | `{ code, key }`: unlist a game |
| `GET` | `/api/ice` | → `{ iceServers: [...] }` for `RTCPeerConnection` / PeerJS |

## Troubleshooting

- **"Still trying…" when joining a friend.** The two networks can't connect directly. Set up the Cloudflare relay (step 4), or try again on a different network (e.g. Wi-Fi instead of mobile data).
- **Server browser says it can't reach the list.** Check `systemctl status pong-api` and the nginx `location /api/` block.
- **Relay not turning on.** Run `journalctl -u pong-api -n 50`. A "Usage check failed" line includes Cloudflare's error message.
- **Restart the API:** `sudo systemctl restart pong-api`. The game itself is a static file, so after copying a new version, just refresh the page.
