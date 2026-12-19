# Repo Radar Hub (v2.0)

Repo Radar runs on your own ZimaOS / Docker server as the central discovery, story-radar, and Discord triage hub for **handhelds.wtf** and **retrohandhelds.gg**.

In addition to watching GitHub keywords and tracking repo releases, commits, README edits, and star spikes, Repo Radar v2.0 polls **6 pluggable signal channels**:

1. **GitHub + Structured Catalogs** — keyword discovery, tracked-repo releases, PortMaster `ports.json`, Obtainium packs, and awesome-lists
2. **Reddit** — `r/SBCGaming`, `r/EmulationOnAndroid`, `r/Handhelds`, `r/portmaster`, `r/RetroHandhelds` (JSON + automatic RSS fallback)
3. **Community Hubs & RSS** — GBAtemp, Itch.io, Dolphin/Libretro blogs, and YouTube channel RSS feeds
4. **Bluesky & Mastodon** — public AppView searches, author feeds, and hashtag timelines (zero auth required)
5. **X / Twitter** — official API v2 Bearer Token or configurable RSS bridge fallback
6. **Discord Announcements** — watches bridged/followed OEM & CFW announcement channels directly via the bot

Signals across platforms are merged over a **72-hour rolling window**, scored on two axes (**Catalog Fit** for `handhelds.wtf` and **Editorial Newsworthiness** for `retrohandhelds.gg`) via **Gemini Flash** (or OpenAI-compatible / Anthropic / zero-cost heuristic fallback), staged to `handhelds.wtf` Supabase (`discovery_candidates`), and routed across **4 Discord channels**:

- **`#catalog-drafts`** — `[Publish to WTF]` · `[Watch]` · `[Dismiss]` · `[Edit in Admin]`
- **`#story-pitches`** — `[Claim Story]` · `[Save to Backlog]` · `[Dismiss]`
- **`#repo-watch`** — GitHub discoveries & tracked-repo release/commit/star-spike updates
- **`#qa-alerts`** — incoming webhook alerts (`POST /api/qa-alerts`) from `handhelds.wtf` QA & `handheld.deals` scrapers

Everything still runs in one tiny Node 24 container with SQLite (`node:sqlite`) and a single npm dependency (`discord.js`).

## How it works

```
every 3h ─┬─ GitHub keywords + batched GraphQL tracked-repo update checks
          │     • stable releases of already-listed handhelds.wtf entries auto-update
          ├─ 6 pluggable source adapters (PortMaster, Reddit, RSS, Bluesky, Mastodon, X)
          │     • plus real-time Discord announcement ingest channels
          ├─ 72h cross-source clustering + Gemini Flash / heuristic dual-axis scorer
          ├─ Stage qualifying drafts into handhelds.wtf Supabase (discovery_candidates)
          └─ 4-channel Discord triage:
                • High-score spikes alert immediately with interactive buttons
                • Medium-score items roll into a daily digest
```

The first search for a keyword looks back 14 days for new repos and 3 days for pushes. After that, each check covers the time since the previous check, with a one-hour overlap. When you track a repo, its baseline is recorded straight away. Its first update shows up at the next change, so tracking an existing repo doesn't flood you with old history.

## Install on ZimaOS

ZimaOS only installs prebuilt images, so the image has to be published somewhere first.

### 1. Get the image

**Option A: let GitHub build it (recommended).** On every push to `main`, the workflow in `.github/workflows/docker.yml` builds an image for amd64 and arm64. It publishes the image to Docker Hub and to GitHub Container Registry (GHCR).

Docker Hub is the better source for ZimaOS. ZimaOS pulls Docker Hub images reliably. For ghcr.io images, if the direct pull fails, ZimaOS falls back to a third-party mirror (`ghcr.1panel.live`) that no longer exists, so the install fails with `lookup ghcr.1panel.live: no such host`. Private GHCR packages always hit this, because the anonymous pull is refused first.

To turn on Docker Hub publishing, do this once:

1. On [hub.docker.com](https://hub.docker.com), go to Account settings → Personal access tokens → Generate new token, and give it **Read & Write** access.
2. In this GitHub repo, go to Settings → Secrets and variables → Actions:
   - On the **Variables** tab, add `DOCKERHUB_USERNAME` with your Docker Hub username.
   - On the **Secrets** tab, add `DOCKERHUB_TOKEN` with the token from step 1.
3. Re-run the latest **Build image** workflow from the Actions tab, or push to `main`.

The image appears as `<your-username>/repo-radar:latest`. Docker Hub creates the repository as public on first push. Until both settings exist, the Docker Hub steps are skipped and only GHCR is published.

To use GHCR instead, make the package public: GitHub → your profile → Packages → repo-radar → Package settings → Change visibility. Then set `image: ghcr.io/admyrick/repo-radar:latest` in the compose file.

**Option B: build it on the ZimaOS box.** This needs no registry.

```sh
scp -r repo-radar you@zimaos.local:/DATA/AppData/repo-radar/src
ssh you@zimaos.local 'cd /DATA/AppData/repo-radar/src && docker build -t repo-radar:local .'
```

Then change `image:` in `docker-compose.yml` to `repo-radar:local`. After a rebuild, the container has to be recreated; a restart keeps running the old image.

### 2. Import the compose file

In ZimaOS, go to App Store → **+** → **Install a customized app** → **Import**, then choose `docker-compose.yml`.

The dashboard runs on port **8642**, and the database lives in `/DATA/AppData/repo-radar/data/repo-radar.db`. The app's ZimaOS tile uses the GitHub icon.

If you want a login prompt, set `AUTH_PASSWORD` before importing. Otherwise anyone on your network can open the dashboard.

### 3. Add a GitHub token

You need a token for update checks, and it also speeds up searches.

1. Go to GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token.
2. Choose **Public repositories (read-only)** for repository access. No other permissions are needed.
3. Paste the token into the dashboard under **Settings → GitHub**. You can also set `GITHUB_TOKEN` in the compose file.

Search, which runs about 30 calls a minute with a token, is the slow part. With the 33 starter keywords, a check takes about 2–3 minutes. Tracked-repo checks cost 1 GraphQL call per 20 repos.

### 4. Connect Discord (optional)

**Bot with buttons:**

1. Go to [discord.com/developers](https://discord.com/developers/applications) → New Application → Bot → Reset Token, and copy the token.
2. Under OAuth2 → URL Generator, tick `bot`, then the permissions **Send Messages**, **Embed Links** and **Read Message History**. Open the generated URL and add the bot to your server.
3. In Discord, turn on User Settings → Advanced → Developer Mode. Then right-click your alerts channel → **Copy Channel ID**.
4. In the dashboard's **Settings → Discord**, paste the bot token and channel ID, and set **Dashboard address** (for example `http://zimaos.local:8642`). Then press **Send a test message**.

The bot connects out to Discord, so you don't need port forwarding or a public URL. No privileged intents are required.

**Webhook only:** paste a channel webhook URL instead. You get the same alerts, but without buttons.

When you triage a repo in the dashboard, the original Discord message is updated to match. The reverse works too.

## Using the dashboard

| Key | Action |
| --- | --- |
| <kbd>J</kbd>/<kbd>K</kbd> or ↓/↑ | Move through the list |
| <kbd>A</kbd> | Track |
| <kbd>B</kbd> (or <kbd>X</kbd>) | Dismiss |
| <kbd>I</kbd> | Back to the inbox |
| <kbd>U</kbd> | Undo the last triage |
| <kbd>O</kbd> | Open on GitHub |
| <kbd>N</kbd> | Write a note |
| <kbd>Space</kbd> | Select for bulk actions |
| <kbd>/</kbd> | Search |
| <kbd>G</kbd> then <kbd>I</kbd>/<kbd>T</kbd>/<kbd>A</kbd>/<kbd>K</kbd>/<kbd>S</kbd> | Go to Inbox, Tracked, Activity, Keywords or Settings |

- **Inbox**: new discoveries, with the README rendered in the side pane. You can filter by keyword, language, or new versus active, and sort by "fastest growing" to bring up repos that are gaining stars quickly.
- **Tracked**: repos you follow, sorted by their latest update.
- **Activity**: updates on tracked repos, grouped by day. Selecting one marks it as seen.
- **Dismissed**: never comes back to the inbox. **Block owner** dismisses everything from that user or org and skips them in future searches.
- **Keywords**: add several at once (one per line), group them, switch them on or off, and use **Preview** to see how noisy a query is before relying on it.
- **Settings**: tokens, schedule, thresholds and a log of recent checks. **Download review state** exports your keywords, tracked repos with notes, and dismissed repos as JSON.

### Keyword syntax

Each keyword is a fragment of a [GitHub repository search](https://docs.github.com/en/search-github/searching-on-github/searching-for-repositories). Repo Radar adds the date, star and fork filters itself.

```
muos                          name, description or topics
minui OR nextui               either term
"pegasus frontend"            exact phrase
topic:retro-handheld          repos with that topic
anbernic in:readme            also search READMEs (noisier)
emulator language:kotlin      language filter
user:rocknix                  everything from one owner
```

When you change a keyword's query, it gets a fresh lookback window on the next check.

## Settings reference

| Setting | Default | Notes |
| --- | --- | --- |
| Check every | 180 min | `POLL_INTERVAL_MINUTES` env var also works |
| New repos: first look back | 14 days | per keyword, first search only |
| Active repos: first look back | 3 days | |
| Active repos: minimum stars | 5 | keeps brand-new forks and spam out of "Active" |
| Results per search | 2 pages (200) | GitHub returns at most 1,000 results per query |
| Group commits within | 24 h | |
| Star spike | +25 and +20% in 7 days | |
| Digest above | 8 items | per check, per type |

Environment variables (`GITHUB_TOKEN`, `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `DISCORD_WEBHOOK_URL`, `DASHBOARD_URL`) are used when the matching field in Settings is empty. Values saved in the dashboard take priority.

## Running elsewhere

```sh
docker compose up -d          # any Docker host; the x-casaos blocks are ignored
# or, without Docker (Node 22.13+):
npm install && DATA_DIR=./data npm start
```

## Files

```
src/server.js    HTTP API, static dashboard, startup
src/poller.js    scheduler, keyword discovery, GraphQL update checks, star spikes
src/github.js    REST/GraphQL client with rate-limit pacing
src/discord.js   bot (buttons) or webhook alerts
src/repos.js     queries shared by the API, poller and bot
src/db.js        SQLite schema and settings
src/seed.js      starter keywords (applied once, on first start)
public/          dashboard (plain HTML/CSS/JS, no build step)
```
