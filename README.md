# Void hub

Local stream hub for the Void channel. One `docker compose` stack is the source of truth for
the raw event history (Twitch, OBS) and viewer data: chat, logs, ranks, sounds, alerts and stats. No avatar or webcam.

## Quick start

Double-click **`Start Void.cmd`** before you stream. It finds the hub, starts OBS and arranges four windows on the right monitor: the dashboard, a browser window with StreamElements and the Twitch Stream Manager as tabs, Discord and OBS. The tabs are listed at the top of `arrange-windows.ps1`.

| File | What it does |
|---|---|
| `Start Void.cmd` | Opens and arranges everything for a stream |
| `Arrange Windows.cmd` | Only puts the windows back in place |
| `Move to Pi.cmd` | Once: moves the hub, database and logins from this PC to the Raspberry Pi |
| `Update Pi.cmd` | Sends changed code or sounds from this folder to the Pi. Data stays |
| `Upload to GitHub.cmd` | Uploads the code to GitHub. Logins, backups, fonts and branding stay out |

## The hub on the Raspberry Pi

- Status of the Pi, its Docker containers and databases: **http://pi-status.local**. Anyone in the home network can look at it; it cannot change anything.
- Port 80 on the Pi belongs to Caddy (n8n, start page on https://pi.local). `Update Pi.cmd` adds one file, `voidhub.caddy`, to its `sites` folder, so both addresses work without a number. Delete that file and restart Caddy to undo it. The addresses with `:8620` always work.
- Address: **http://voidhub.local** (opens the dashboard). It runs in Docker in `~/void-hub` on the Pi and starts by itself with the Pi.
- `pi.json` (made by the move) tells this PC where the hub is. It holds the key that lets this PC in: keep it private.
- **Who gets in:** only this PC. Start Void introduces it, also when its address changed. For another device, add `ALLOWED_IPS=192.168.1.50` to `~/void-hub/.env` on the Pi and run `docker compose up -d` there.
- **OBS** stays on this PC. The hub connects to it through the home network (Windows firewall rule "Void hub to OBS") and points its browser sources to the new address by itself.
- **Backups:** every day in `~/void-hub/backups` on the Pi. Start Void copies the newest one here if the Pi knows your SSH key (no password).
- Logs: `ssh` to the Pi, then `cd ~/void-hub && docker compose logs -f hub`
- **Back to the PC:** stop it on the Pi (`docker compose stop`), delete `pi.json`, run Start Void. The PC then has the data from before the move, and the Twitch logins must be connected again.

## Start / stop by hand (only while the hub runs on this PC)

```powershell
docker compose up -d --build     # start (or update after code changes)
docker compose down              # stop (data is kept in the pgdata volume)
docker compose logs -f hub       # watch the hub log
```

Optional Grafana for stats dashboards: `docker compose --profile stats up -d`, then http://localhost:3000.

## Pages

| Page | Where it runs | What it does |
|---|---|---|
| http://voidhub.local/dashboard | any browser | Who's talking (latest message per person), live chat with optional ping, who's in chat, activity feed |
| http://voidhub.local/events | any browser | All stored events, filterable, click a row for full details |
| http://voidhub.local/bots | any browser | Twitch and Discord bot: connect, build the Discord server, commands, keyword replies, timed messages, moderation |
| http://voidhub.local/setup | any browser | Twitch login, OBS link, viewer data deletion |
| http://voidhub.local/overlay?obs=1 | OBS browser source "Void overlay" (added from the Setup page) | Plays stream sounds; shows nothing |

## Setting it up from GitHub

1. Copy `.env.example` to `.env` and fill in your own passwords.
2. Optional, for the chat font: put `blockletter.otf`, `aeonik-medium.ttf` and `aeonik-bold.ttf` into `hub/public/fonts/`. They are licensed, so they are not in the repository.
3. `docker compose up -d --build`, then open http://localhost:8620. To run it on a Raspberry Pi, use `Move to Pi.cmd`.

## Break screen (BRB, AFK)

The Break buttons on the dashboard switch OBS to the scene "Void break": full screen with chat and a timer. The first use creates the scene. "I'm back" returns to the scene from before. Switching to or from that scene in OBS (hotkey, Stream Deck) works too. During a break the hub mutes the microphones set in OBS under Settings > Audio and switches them back on afterwards.

## Bots (Voidkeeper)

- **Twitch:** its own account, connected by code on the Bots page. Needs `/mod <name>` in your chat to remove links and blocked words. Without it, answers come from your own account.
- **Discord:** bot token on the Bots page, then the invite link, then "Build server" (layout in `hub/src/discordlayout.ts`). Needs the Server Members and Message Content intents. It never deletes anything.
- **Ranks in Discord:** members press "Connect Twitch / my rank" in #roles and type the code in Twitch chat (`!link CODE`). They then get the role of their Void rank and sub tier (Orbit, Freefall, Devoured, plus Supporter). Updated at once on a rank-up or sub, otherwise every 10 minutes. `!unlink` or "Disconnect" removes it.
- **YouTube:** new public videos and shorts of the channel set on the Bots page are posted in Discord #videos (checked every 5 minutes through the public feed, no login). Never unlisted or private ones: each video page is checked before posting, and anything unclear is held back.
- Tokens are stored in the database (`secrets` table), so backups contain them: keep the backup folder private.
- Run only one hub at a time. Two hubs with the same bots answer everything twice.

## Data

- **Database:** PostgreSQL 17 in the `pgdata` volume. Schema in `hub/src/migrations/` (migrations run automatically on start).
- **Raw events:** every event is kept in `events` as received, so new statistics can be calculated over the full history later.
- **Backups:** a nightly `pg_dump` goes to `BACKUP_DIR` (default `./backups`), kept for `BACKUP_KEEP_DAYS`. Restore with
  `docker compose exec -T db pg_restore -U void -d void --clean < backups\void-YYYY-MM-DD.dump`.
- **Viewer deletion:** Setup page → "Delete a viewer's data", or `POST /api/privacy/delete {"who": "<login or id>", "optOut": true}`.
  This deletes the viewer's messages, presence samples, raw events and profile in one transaction. Opt-out stops future recording.
  Only a one-way hash is kept in `deletion_log`.
- **Settings:** `.env` (database password, backup folder). Keep it private.

## API

- `GET /api/health`
- `GET /api/events?limit=50&source=&type=&types=&before=`: raw events, newest first (type = prefix, types = exact list, before = id for paging)
- `GET /api/messages/recent?limit=100`: latest chat messages
- `GET /api/viewers/present`: who is in chat right now (latest chatter sample while live)
- `GET /api/messages/search?q=...`: full-text chat search (supports `"exact phrase"`, `-exclude`, `or`)
- `GET /api/viewers?q=...`: fuzzy viewer lookup
- `POST /api/privacy/delete`
- `WS /live?role=overlay|control|widget`: live channel

