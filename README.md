<div align="center">

# 🏙️ SLEEK CITY

**A free 3D open-world driving game that runs in your browser — with online multiplayer.**

Drive the city, race your friends, beat checkpoint challenges and deliver cargo. Works on PC and on phones.

</div>

---

## ✨ Features

- 🌍 **Online multiplayer**: public lobbies (up to 20 players) and private lobbies with a room code (up to 8)
- 🏁 **Races**: circuits with laps and sprints, shared countdown, live positions, results for everybody
- 🧭 **Route preview**: the glowing road line runs through the next gates, signs and a banner tell you *left / right / straight* **before** you reach a checkpoint
- ⏱️ **Checkpoint challenges** with lobby and global top-10 times
- 📦 **Delivery jobs** that pay cash
- 🚗 **10 cars** to buy and customise (colours, driver outfit), headlights, boost, horn
- 💬 **Chat**, other players' cars, drivers and lights are synced
- 🎵 **Radio**: built-in stations, online radio, your own stream and LITT Live
- 📱 **Made for phones**: two-thumb controls (steering pad + gas / brake / boost pad you can slide on), big readable radio panel, installable as an app (PWA)
- ⚡ **Fast start**: loading screen, self-hosted 3D engine, offline cache for repeat visits
- 🚫 No traffic during online races, so every race is fair

## 🎮 Controls

| | PC | Phone (landscape) |
|---|---|---|
| Drive | `W A S D` / arrow keys | left thumb: steer pad · right thumb: gas / brake |
| Boost | boost key (see in-game help) | ⚡ button above gas (slide up from gas) |
| Chat | `/` | chat button |
| Lobby & activities | `T` | 🌐 button |
| Player list | `L` | |
| Radio volume | `[` and `]` | radio panel |

The full list is in the game: **Menu → How to play & controls**.

## ▶️ Play locally (1 minute)

You only need [Node.js](https://nodejs.org) (LTS).

```bash
node dev-server.js
```

Open <http://localhost:8787>. Open it in **two tabs** to test multiplayer (each tab is one player). Friends on your Wi-Fi can join with `http://<your-computer-ip>:8787`.

## ☁️ Put it online (Cloudflare, free plan)

The game files **and** the multiplayer server run together as one Cloudflare Worker.

### Option A — from your computer (no GitHub needed)

```bash
npx wrangler@latest login
npx wrangler@latest deploy
```

Wrangler prints your link, e.g. `https://sleek-city-online.YOURNAME.workers.dev`.

### Option B — from GitHub (auto-deploys on every push)

1. Put this repository on GitHub.
2. Cloudflare dashboard → **Workers & Pages → Create → Import a repository** → pick the repo.
3. Build command: *(leave empty)* · Deploy command: `npx wrangler deploy` → **Save and Deploy**.

### Your own domain

Cloudflare dashboard → your Worker → **Settings → Domains & Routes → Add → Custom domain**.
Then open `wrangler.jsonc` and put your address in `ALLOWED_ORIGINS` (for example `"https://yourdomain.com"`) so only your site can open game connections. Leaving it empty allows every site.

### Only want the game, no multiplayer?

The `public/` folder is a plain static website. You can host it anywhere (GitHub Pages, Cloudflare Pages, Netlify). Online play then needs a deployed Worker: open the game once with `?server=https://YOUR-WORKER.workers.dev` at the end of the address and it remembers it.

## 🗂️ What's in this repo

```
public/            the game (index.html), self-hosted three.js, icons, PWA files, Cloudflare cache rules
src/worker.js      Cloudflare Worker + Durable Objects entry point
src/room.js        lobbies, races, challenges, deliveries (the server decides all results)
src/directory.js   public lobby list + global leaderboards
src/data.js        routes, depots, spawn points and limits (tune the game here)
dev-server.js      local test server (no dependencies)
wrangler.jsonc     Cloudflare configuration (free plan compatible)
```

## 🛡️ Fair play

The server checks checkpoint order, laps, finish order, times, deliveries and rewards, and rejects teleports and impossible speeds. It does not simulate full physics, so this is friends-and-fun level protection, not esports anti-cheat.

## 💡 Good to know

- Free-plan limits are set by Cloudflare and can change: see the [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) pages.
- Driving on a phone needs landscape. The game asks you to rotate when you start.
- 3D engine: [three.js](https://threejs.org) r128 (MIT licence), included in `public/vendor/`.

## 🙌 Credits

Game created by **Sleek**. Multiplayer, phone controls and polish added in v2.
