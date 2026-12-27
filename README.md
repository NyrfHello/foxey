# Foxey

A standalone Discord bot that posts random still-image Reddit posts on a
schedule and on demand, built with TypeScript (plus plain JavaScript for
settings and test commands) and [discord.js v14](https://discord.js.org/).

No Reddit API key is required: posts come from the free
[Arctic Shift](https://arctic-shift.photon-reddit.com) public archive API.

> Split out from `woofies` so Reddit posting runs as its own dedicated bot.

## Quick start

1. **Create a Discord bot**
   - Go to https://discord.com/developers/applications -> New Application -> Bot.
   - Copy the bot token.
   - No privileged Discord intents are required (uses `GatewayIntentBits.Guilds`
     only).
   - Invite the bot with the `bot` and `applications.commands` scopes and make
     sure it can send messages in your target channel.

2. **Install and configure**

   ```bash
   npm install
   cp .env.example .env
   # Edit .env: fill in DISCORD_TOKEN and DISCORD_CHANNEL_ID
   ```

   Node.js **22.13 or newer** is recommended.

3. **Run it**

   ```bash
   npm run dev                  # development (auto-restarts on file changes)
   npm run build && npm start   # compiled production build
   ```

   Run `/ping` to verify it is online, `/post` to send a post from your pool,
   or `/randompost subreddit:<name>` to fetch from any subreddit.

## Commands (42 total)

- **Posting (12):** `/post`, `/randompost`, `/randomfrom`, `/r`, `/p`, `/d`,
  `/searchpost`, `/postfrom`, `/shuffle`, `/postid`, `/preview`, `/lastpost`.
- **Info (18):** `/ping`, `/version`, `/uptime`, `/health`, `/nextpost`,
  `/subreddits`, `/subredditinfo`, `/about`, `/sources`, `/changelog`,
  `/invite`, `/status`, `/logs`, `/errors`, `/commandstats`, `/poststats`,
  `/help`, `/feedback`.
- **Settings (11, admin in servers or bot DM):** `/addsubreddit`,
  `/removesubreddit`, `/setchannel`, `/setschedule`, `/settimezone`,
  `/setstatus`, `/pause`, `/resume`, `/resetstats`, `/resetsettings`,
  `/diagnose`.
- **Testing (1):** `/testpost`.

## Environment variables

Runtime changes made with slash commands are stored in `data/settings.json`
(gitignored) and override `.env` defaults. Use `/resetsettings` to revert.

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | yes | Discord bot token |
| `DISCORD_CHANNEL_ID` | yes | Default channel ID for scheduled posts |
| `BOT_STATUS` | no | Custom status text shown under the bot's name (default `browsing reddit`) |
| `TIMEZONE` | no | IANA timezone for cron and `/nextpost` (defaults to system timezone) |
| `SUBREDDITS` | no | Default comma-separated subreddit pool |
| `POST_CRON` | no | Cron schedule (default `0 */6 * * *`, every 6 hours) |

## How it works

- On each scheduled tick or manual request, Foxey pulls up to 1000 recent
  posts (10 pages) from Arctic Shift.
- It skips GIFs, videos, text posts, external links, and recently posted IDs
  (remembered in memory, up to 100 IDs).
- Before posting, it checks that the chosen image URL still responds with a
  still image (`image/*`, excluding `image/gif`) to avoid broken cards.
- Posts are rendered using Discord Components V2 cards with a Reddit-orange
  accent stripe and media gallery.

## Project structure

```
src/
├── index.ts                      # Entry point and clean shutdown hooks
├── config.ts                     # Reads .env and exports typed defaults
├── version.ts                    # Bot version shown by /version
├── settings.ts                   # Saved settings (data/settings.json)
├── stats.ts                      # Anonymous aggregate counters (data/stats.json)
├── reddit.ts                     # Arctic Shift API client + meme-api fallback
├── pixiv.ts                      # Pixiv artwork search, cache, and multi-page loader
├── danbooru.ts                   # Danbooru character search (SFW + 18+)
├── poster.ts                     # Components V2 card builder and sender
├── scheduler.ts                  # node-cron scheduler for automated posts
├── utils/
│   ├── atomicWrite.ts            # Crash-safe atomic file writes
│   └── logger.ts                 # Timestamped console logger
└── bot/
    ├── client.ts                 # Discord client setup (Guilds intent only)
    ├── presence.ts               # Idle custom status
    ├── registerCommands.ts       # Registers global slash commands
    ├── events/
    │   └── interactionCreate.ts  # Slash command and /help button router
    └── commands/
        ├── index.ts              # Registered command list
        ├── guards.ts             # Shared admin/DM settings guard
        ├── posts/                # 12 posting commands (Reddit, Pixiv, Danbooru)
        ├── info/                 # 18 info and stats commands
        ├── settings/             # 11 settings commands (JavaScript)
        └── testing/              # testpost.js
```

## Privacy & logging

- Normal activity is **not** logged (no usernames, server/channel IDs, post
  links, or subreddit names). Command uses log only `someone used "/<name>"!`.
- Anonymous counters and generic error messages live in `data/stats.json`
  (gitignored).
