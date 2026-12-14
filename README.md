# asg-elevator-bot

Your elevator access code from [ASG](https://asg.ge), without calling ASG or
opening the ASG app. The service fetches the code from ASG's backend
(`api.asg.ge`) with your account, keeps it fresh and makes it available through:

- **Telegram bot**: `/code` on demand, and new codes pushed to a chat or channel.
- **HTTP API**: for anything that can send an HTTP request.

Unofficial and not affiliated with ASG. It makes the same requests as the ASG
Android app (3.0.19), so ASG can change or block them at any time.

Node 26+, TypeScript run directly by Node, no runtime dependencies. Docker
image: `ghcr.io/7rulnik/asg-elevator-bot` (amd64, arm64).

## How it works

- The service keeps one ASG session in `/data/asg-session.json` (mode 600).
  When the access token expires, it refreshes it the way the app does.
- It asks ASG for a new code 5 s after the current one expires. It also checks
  every 6 h (`ASG_SYNC_INTERVAL_MINUTES`) in case the code changed early.
  Failures back off: 30 s, 1 min, 2 min, 5 min, 10 min, then every 15 min.
- `/code` and `GET /api/code` serve the cached code until it expires, so
  polling them never reaches ASG. A forced refresh reaches ASG at most once
  per 30 s, like the app.
- If ASG ends the session (`PHONE_DETACHED`, or a refresh token that no longer
  works), the service stops syncing and messages the Telegram admin once.
  Usually this happens because the ASG phone app logged in again with
  "take over session". Log in again from Telegram or the API; no shell needed.
- Codes, OTPs and tokens are never logged.

## Telegram: bot or channel?

Both, in one bot:

- **Bot** (main use): users send `/code` and get the code with its expiry.
  The admin adds users with invite links and can log the service in to ASG
  from the chat. Strangers are told to ask for an invite.
- **Push** (optional): new codes go to each chat in `TELEGRAM_NOTIFY_CHAT_IDS`,
  in a pinned message. While that message is the last one in the chat, a new
  code edits it. Once anything else is posted after it (a `/code` reply, a
  message from someone), the next code is posted as a new message: the bot pins
  it and deletes the old one. A chat can be a private channel (add the bot as an
  admin; the id looks like `-100…`), a family group, or user ids. Leave it empty
  if you only want `/code`.

Edits are silent: Telegram notifies people about new messages, not edits or
pins. Telegram's "pinned a message" notice doesn't count as a message after the
code. The bot can't read chat history, so it goes by what it sees: its own
messages, everything in a private chat, and posts in a channel where it is an
admin. In a group it sees other people's messages only as an admin (or with
privacy mode off in @BotFather); otherwise it may edit a code message that is
no longer the last one. To pin in a group or channel the bot needs that admin
right ("Pin messages" in a group, "Edit messages of others" in a channel);
without it the code is still posted and edited, just not pinned. Telegram lets
bots delete a message only within 48 h of sending it, so an older code message
is unpinned instead. The message ids are kept in
`/data/telegram-code-messages.json`.

A channel alone can't answer questions or handle a login, which is why the bot
is the core and the channel is optional.

| Command | Who | What |
| --- | --- | --- |
| `/code` | users | Current code, cached until it expires |
| `/refresh` | users | Ask ASG now (at most every 30 s) |
| `/status` | users | Session state, next sync, last error |
| `/invite` | admin | One-time invite link for one person, valid 24 h |
| `/users` | admin | Who can use the bot, with their ids |
| `/revoke ID` | admin | Remove a user |
| `/revoke invites` | admin | Cancel all unused invite links |
| `/login` | admin | ASG sends the login SMS to `ASG_PHONE` |
| `/otp 123456` | admin | Finish the login; the message with the OTP is deleted |
| `/otp 123456 takeover` | admin | Same, and replace the session of the ASG phone app (logs that app out) |

There is one admin, `TELEGRAM_ADMIN_USER_ID`. The admin's chat shows the admin
commands in the menu; everyone else sees only the user commands.

### Set up the bot

1. In Telegram, ask @BotFather for `/newbot` and copy the token into
   `TELEGRAM_BOT_TOKEN`.
2. Start the service and message the bot. It replies with your user id. Put
   it into `TELEGRAM_ADMIN_USER_ID` and restart.

### Add a user

1. Send `/invite` to the bot. It replies with a link like
   `https://t.me/<bot>?start=…`.
2. Forward the link to the person. When they open it and press **Start**, they
   are added, and the bot tells you who joined.

Each link works for one person and expires after 24 h. Users are saved in
`/data/telegram-users.json`, next to the session file, so they survive restarts.
`/users` lists everyone; `/revoke ID` removes someone.

## HTTP API

Every `/api/*` route needs `Authorization: Bearer $API_TOKEN`. If `API_TOKEN`
is not set, all `/api/*` routes return 403. Responses are JSON with
`Cache-Control: no-store`.

| Method and path | Result |
| --- | --- |
| `GET /health` | `{"status":"ok"}`, no auth (for container health checks) |
| `GET /api/code` | `{code, expiresAt, expiresAtUnix, remainingSeconds, cached, source, stale, qr}` |
| `POST /api/code/refresh` | Same as above, after asking ASG (30 s cooldown) |
| `GET /api/status` | `{session: "active" \| "login_required", loginReason, code: {expiresAt, …} \| null, lastSyncAt, lastError, nextSyncAt}` (no code value) |
| `POST /api/login/request-otp` | Body optional `{"phone": "…"}`, default `ASG_PHONE`. Returns `{activeSession}`. One per minute |
| `POST /api/login/verify-otp` | `{"otp": "123456", "takeover": false}`. Returns `{authenticated: true, code}` |

Errors look like `{"error": "CODE"}`:

| Status | Meaning |
| --- | --- |
| 401 | Bad or missing token |
| 400 | Bad input |
| 429 | Too many OTP requests; see `Retry-After` |
| 502 | ASG refused or failed, e.g. `NETWORK_ERROR`, `CODE_EXPIRED` |
| 503 | A login is needed: `LOGIN_REQUIRED`, `SESSION_EXPIRED` or `PHONE_DETACHED` |

```sh
curl -H "Authorization: Bearer $API_TOKEN" http://localhost:8787/api/code
```

## Configuration

Copy `.env.example` to `.env`.

| Variable | Default | |
| --- | --- | --- |
| `API_TOKEN` / `API_TOKEN_FILE` | none (API off) | `openssl rand -hex 32`; at least 16 chars |
| `ASG_PHONE` | none | Registered 9-digit number, used for SMS login |
| `ASG_SESSION_FILE` | `data/asg-session.json`; in Docker, `/data/asg-session.json` | |
| `ASG_SYNC_INTERVAL_MINUTES` | `360` | `0` means sync only at expiry |
| `HTTP_HOST`, `HTTP_PORT` | `127.0.0.1`, `8080`; in Docker, `0.0.0.0` | |
| `TZ` | `Asia/Tbilisi` | Time zone used in Telegram messages |
| `TELEGRAM_BOT_TOKEN` / `_FILE` | none (bot off) | |
| `TELEGRAM_ADMIN_USER_ID` | none | Your numeric Telegram user id; the bot tells you it |
| `TELEGRAM_NOTIFY_CHAT_IDS` | none | Chats and channels where new codes are pushed, in a pinned message that is edited while it is the last one |

## Run

### Docker

```sh
mkdir asg-elevator-bot && cd asg-elevator-bot
curl -fsSLO https://raw.githubusercontent.com/7rulnik/asg-elevator-bot/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/7rulnik/asg-elevator-bot/main/.env.example
chmod 600 .env          # fill in API_TOKEN, ASG_PHONE and the Telegram settings
mkdir -m 700 data       # on Linux: sudo chown 1000 data, or set `user:` in compose.yaml
docker compose up -d
docker compose logs -f
```

Then log in to ASG once. Send `/login` to the bot and finish with
`/otp CODE` from the SMS, or use the login API. If ASG reports that another
device is logged in, `/otp CODE takeover` replaces that session, and the ASG
app on that device is logged out.

Tags: `latest` follows `main`; releases are `X.Y.Z` and `X.Y`. Pin a release
in `compose.yaml` to control upgrades.

The image is `node:26-alpine` plus `src/`. It runs as a non-root user (uid
1000) with a read-only root filesystem, and has a health check on `/health`.

**One process per session file.** Each token refresh replaces the refresh
token. Never run two copies with the same session file, or one of them will be
logged out. Logging in to the ASG app with "take over session" ends the
service's session too; the bot then asks the admin to `/login`.

### From source

```sh
pnpm install          # only for typecheck; the service has no runtime deps
pnpm start            # = node src/main.ts
pnpm test && pnpm typecheck
pnpm cli code         # CLI: code [--fresh], request-otp, verify-otp [--takeover], login --pid, import-tokens
docker build -t asg-elevator-bot .
```

## License

MIT
