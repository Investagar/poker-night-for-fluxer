# Poker Night for Fluxer

Poker Night is a self-hosted **Fluxer bot and browser-based Texas Hold’em game** for one Fluxer community. Start a private table from chat or the web lobby, then play with up to 10 seated players while staying in Fluxer voice. No Activity support is required.

The bot checks community membership. Chat commands are optional. The settlement ledger records payments made outside the app; Poker Night never collects or transfers money.

**Hosting a game for your community?** Start with the [operator guide](docs/operator.md) and [Fluxer configuration](#configure-fluxer). **Contributing?** See [Development and tests](#development-and-tests).

## Start a game

1. **Create a table.** If [chat commands](#chat-commands) are enabled, send `!pokernight` in your Fluxer community. The bot DMs you two links. Keep the **Table master** link private and open it with the account that requested the game. Alternatively, sign in on the web and select **Create a table**.
2. **Set the blinds.** Choose **Chips** or **Money**, select **Next**, enter both blinds and select **Save blinds**. For a USD game with quarter-dollar blinds, enter `0.25` and `0.50`.
3. **Invite players.** Share only the **Player invite** from the DM or use **Invite → Copy link** on a web-created table. Guests sign in and select **Buy in** to request a seat. They can spectate while waiting.
4. **Fund seats and deal.** In **Table master → Players**, approve each guest with a starting stack. Use **Give chips** or **Fund seat** for your own stack. Record cash only if it actually changed hands. With at least two funded players, select **Start game**.

## How it works

- One Node.js process (Fastify) serves the React UI, the Fluxer OAuth flow, a small JSON API, and the table WebSocket, all on one origin.
- Sign-in uses Fluxer OAuth2 (authorization code with `identify`, single-use `state`, S256 PKCE). After sign-in the app discards the OAuth tokens. The app's bot checks community membership and reads display profiles over REST. Its optional Gateway connection handles text commands; play does not depend on that connection.
- Data lives in one SQLite file (built-in `node:sqlite`, WAL mode) on a persistent volume. Sessions, tables, seats and invite hashes survive restarts.
- The table creator starts as **Table master**. Invite links use `/join/<tableId>#<token>`. The fragment is not part of the HTTP request URL. The page sends the token in an authenticated request body; the server stores only a hash. The browser that creates or replaces an invite saves the full link in local storage. On a shared device, treat that link as private. **Replace invite link** invalidates the previous link for new requests.
- An invite does not take a seat. The Table master reviews each guest’s Fluxer profile and enters their starting stack in the table’s chosen unit. Leaving **Record cash received** blank records zero cash. A rebuy requires an empty stack.
- **Buy in** opens a spectator view while the Table master reviews the request. The request lives on the table, not in a separate DM. The master can approve or decline while a hand is running. Approved players join the next deal and cannot see anyone’s hidden cards. Refreshing or replacing the invite does not cancel a pending request; declining it or closing the table ends spectator access.
- Losing a browser connection does not remove a player’s seat or stack. If the master’s last tab disconnects and another seated player is online, the master has 15 seconds to reconnect before control passes to the earliest-joined connected player. The master can also transfer control to a connected player from the **Table master** panel.
- The felt shows the master’s next setup action: fund their seat, invite players, approve pending buy-ins, or **Start game**. The server randomly picks the first dealer. The master can change **Turn time** at any time; a change made during a hand applies from the next turn without moving the current turn’s deadline. The master can pause or resume the turn clock. A server restart pauses an interrupted hand.
- **History** opens beside the felt without disconnecting you. **Lobby** warns before you leave an active game or risk handing off Table master; use **Back to table** to return. Signing out during a hand also asks for confirmation. The active seat shows the countdown, and the betting slider uses the legal range. Cards slide out from the dealer and flip when revealed; on narrower windows or long cross-table paths, opponent cards deal in locally from their seat so they never pass over the board, your hand, or controls. **Table sounds** start on and can mute all audio. Reduced-motion mode shows cards immediately without animations. Opponent card backs scale with their seat size.
- Seated players can use **Customize** to change the theme for everyone at the table or wear a hat above their Fluxer avatar. Both changes appear live for players and spectators and survive reconnects. In the same menu, **Ambient motion** controls background animation on this device and follows the device’s reduced-motion preference. **Menu clicks** starts on, is remembered in this browser, and can be switched off without muting gameplay sounds.
- **Chips** uses whole numbers. In **Money** mode, fractional USD blinds such as `$0.25/$0.50` automatically use one-cent chips. Each player can receive a different starting amount, but the table uses one unit.
- The host can change the display for everyone between hands in **Settings → Table display** without changing stacks, wagers, or recorded cash. It also applies to hand details and History. A bet or raise confirmation names the exact bet or raise target. Chip prices and cash use the chosen currency’s precision (whole yen, cents for USD, three decimals for KWD). Upgrading an older table rounds a chip price that can’t be represented to the nearest supported amount, at least one minor unit; stacks and receipts are unchanged.
- Seat cards keep a numeric stack; the pot amount stays visible above a physical chip pile in the center, and each player’s current street bet appears as a labeled chip stack on the felt in front of them instead of cluttering the seat. Bet stacks stay visible throughout the street, then visibly sweep into the pot when the street ends.
- Confirm cash-outs between hands against the player’s current stack and enter the actual cash paid separately. In currency mode, enter cash in the currency’s normal units (e.g. `12.00` USD); in chips mode, enter minor units (`1200`). Poker Night never transfers funds or assumes that stack value equals cash paid. Currency locks after the first entry, and zero is valid for play money.
- Use **Correct the settlement ledger** in the Table master panel to fix a receipt between hands while the table is open; the section stays expanded so every settlement control is visible. Corrections require a reason and keep the original in **History**. A chip-count typo or wrong-seat grant can be corrected or voided only before the next deal, while those chips remain on that seat and no later settlement supersedes the grant. Later cash-amount corrections do not change stacks or undo hands. Use **Stop after hand** when you need time to review and correct records before closing.
- **History** shows completed hands, play-chip adjustments, any outstanding stacks from a closed table, and recorded cash in, out, and net (`out − in`). Hand details use the table’s current chips or currency display. The master sees all records; other players see their own settlement and adjustment records, even after leaving if they previously bought in.

### Table rules

- The button advances clockwise to the next seated player with chips who is not marked away. Heads-up, the dealer is the small blind and acts first preflop and last afterward. A short blind posts its stack; the full big blind is due while other players can bet.
- Your cards show your current hand rank privately. Preflop it’s a pair or high card; from the flop onward it’s the best five cards you can make from your cards and the board. Draws don’t count, and the label disappears when you fold or the hand ends.
- Bets and raises are total amounts for the street. A full raise must add at least the last full bet or raise; short all-ins do not reopen betting unless the amount raised since a player's last action totals a full raise.
- Uncalled bets are returned. Contributions form main and side pots; folded chips stay in the pot, but folded players cannot win. Odd chips in a split go to tied winners clockwise from the left of the dealer.
- At the deadline the server checks if legal, otherwise folds. Two misses in a row mark the player away; they then check or fold immediately and sit out later hands until they choose to return. Heads-up, a timeout that would leave only one eligible seat wakes both funded seats so the match keeps dealing; the Table master remains in control of stopping it.
- The master can click a player’s name to correct their available chips without entering a reason. During a hand, pause first. Committed wagers do not change; additions to an all-in stack are applied after payout. Corrections to play chips never change the cash ledger.
- Showdowns reveal the live hands and their ranks and hold them for six and a half seconds before the next deal. If everyone else folds, the winner has seven seconds to choose **Show my cards** or **Keep them private** beside the result; shown cards stay visible for four seconds before the next deal, and doing nothing keeps them hidden. The result highlights the winner and counts down to the next hand, which the Table master can start early once no decision is pending. Folded cards stay private. The previous result remains in a recap strip during the next hand; **Hand details** opens over the table and closes when you click outside it or press Escape.
- **Stop after hand** can be undone before the next deal. **Cash out** and **Close table** are available only between hands. Closing invalidates the invite and archives remaining stacks without recording fictitious payments.

## Configure Fluxer

1. On the Fluxer instance, create an application. Save its application ID (client ID), client secret, and bot token.
2. Register the exact redirect URI `https://poker.example.com/auth/callback`, substituting your `PUBLIC_ORIGIN`. For local development also register `http://localhost:5173/auth/callback` and `http://127.0.0.1:8080/auth/callback` on a separate development application.
3. Install the bot into the community whose members may play. Membership lookup (`GET /guilds/{id}/members/{user}`) needs no extra channel permissions.
4. Optional: choose a private text channel in that same community, set `FLUXER_CHANNEL_ID`, and grant the bot **View Channel** and **Send Messages** there. Keep it readable only by the intended audience. A host can explicitly post the current invite or a committed aggregate settlement summary (currency and totals, no player names or cards). An unconfirmed post is not retried automatically; check the channel before requesting another.
5. Copy `.env.example` to a private `.env` and fill in the required keys. Never commit `.env`.

At startup the app discovers the API, web app, and media endpoints from `FLUXER_ORIGIN/.well-known/fluxer` (preferring `api_public`, appending `/v1`). It then confirms that `FLUXER_BOT_TOKEN` belongs to a bot account. If discovery fails it retries with backoff. Meanwhile `/healthz` stays healthy and sign-in returns "Fluxer is unavailable".

When discovery advertises a product name, logo, or theme color, Poker Night uses it on the sign-in page. Logos can come from the configured instance or its advertised media origin. Missing branding uses the default Fluxer appearance.

### Chat commands

Set `FLUXER_BOT_COMMANDS=true` to enable the bot's Gateway connection. In the configured community:

- `!pokernight` creates a room owned by the caller and DMs two links: a **Table master** link that opens their control panel after Fluxer sign-in, and a separate shareable invite for players. The bot never posts either link to the originating channel. Allow DMs from the bot; if delivery isn't confirmed, check your DMs and the web lobby before trying again.
- `!pokerleaderboard` replies only in `FLUXER_CHANNEL_ID`. It lists names and running recorded buy-ins, cash-outs and cash net (`out − in`) per currency, only for people who `!pokerleaderboard opt-in`. The net does not value chips still in play. `!pokerleaderboard opt-out` removes your totals from future replies, not from replies already posted. Rankings are command-only; they are not published in the bot profile.

Commands ignore other communities, DMs, bots and webhooks. The bot needs to be able to read the command channel and send messages. Test the intended instance's Gateway discovery and DM policy before relying on chat commands.

### Environment

| Key | Required | Meaning |
| --- | --- | --- |
| `PUBLIC_ORIGIN` | yes | Browser origin of this app, e.g. `https://poker.example.com`. No path, query, fragment or credentials. Must be HTTPS unless `ALLOW_INSECURE_LOCAL=true` and the host is `localhost` or a private LAN IP. |
| `FLUXER_ORIGIN` | yes | Origin of the Fluxer instance, e.g. `https://chat.example.com`. HTTPS unless insecure-local. |
| `FLUXER_GUILD_ID` | yes | Community ID; only its members may sign in. |
| `FLUXER_CHANNEL_ID` | no | Numeric ID of a private text channel for host-initiated posts and `!pokerleaderboard`. Blank disables both. The app confirms the channel belongs to `FLUXER_GUILD_ID` before sending. |
| `FLUXER_BOT_TOKEN` | yes | Bot token of the application; the bot must be in the community. |
| `FLUXER_BOT_COMMANDS` | no | `true` enables `!pokernight` and the configured private-channel leaderboard (default `false`). |
| `FLUXER_CLIENT_ID` | yes | OAuth application ID. |
| `FLUXER_CLIENT_SECRET` | yes | OAuth client secret. |
| `DATABASE_PATH` | yes | SQLite file path. Compose sets `/data/pokerbot.sqlite`. Its directory must be writable, because SQLite keeps `-wal`/`-shm` files beside it. |
| `SESSION_SECONDS` | no | Session lifetime, 300–604800 (default 28800 = 8 hours). |
| `ALLOW_INSECURE_LOCAL` | no | `true` allows plain HTTP for a local/LAN `PUBLIC_ORIGIN` and an HTTP `FLUXER_ORIGIN`, and plain `ws:` for the bot's optional Gateway connection (otherwise `wss:` only). Development only. |
| `TRUSTED_PROXY_CIDRS` | no | Comma-separated proxy IPs/CIDRs whose `X-Forwarded-For` is trusted for rate limiting. Empty trusts none; `/0` is refused. |
| `HOST`, `PORT` | no | Listen address (default `127.0.0.1:8080`; the image sets `0.0.0.0`). |

The app refuses to start on missing or partial credentials or on an invalid value, and prints which key is wrong. It never logs secrets, OAuth codes, invite tokens, or session IDs.

## Development and tests

Use Node.js 26.12.1 or newer (the Node2Shell fix, CVE-2026-111497) and npm.

```sh
npm ci
npm run build          # type-check browser, server and tests; compile server; build UI
npm test               # node --test on test/**/*.test.ts (TypeScript via Node type stripping)
CHROMIUM_PATH=/usr/bin/chromium npm run test:browser   # needs npm run build first
```

For local UI development, set `PUBLIC_ORIGIN=http://localhost:5173` and `ALLOW_INSECURE_LOCAL=true` in `.env`. Register `http://localhost:5173/auth/callback` on a development Fluxer application. Run `npm run dev:server` (Fastify on `127.0.0.1:8080`, restarting on changes) and `npm run dev` (Vite on `localhost:5173`). Then open `http://localhost:5173`. Vite proxies `/auth`, `/api` and `/ws` (with WebSocket upgrades) to the backend.

Automated tests never use `.env` or live Fluxer credentials. The fake service in `test/fake-fluxer.ts` covers discovery, OAuth, community membership and channel/message REST. Browser tests use `playwright-core` against the built app with isolated profiles; set `CHROMIUM_PATH` to an installed Chromium-compatible browser. The settlement scenario uses two mobile-width profiles and keyboard actions. `e2e/proxy.test.ts` needs `openssl` on `PATH`: it terminates TLS in front of the built app to check the secure session cookie, `no-store` headers, origin rejection and a WSS socket across the heartbeat interval. The unit/integration run includes an online SQLite backup restored into a separate app. The running app has no fake provider or demo login.

The **Release checks** workflow runs the build, unit/integration tests, and Chromium suite on each push to `main` and on the exact pull request commit. It also runs the Linux container smoke and scans that same runtime image with Trivy. Any CRITICAL finding or detection of CVE-2026-111497 blocks release. A separate job publishes the tested image on trusted pushes and weekly rebuilds. Pull requests and manual runs only validate; they never publish. No live Fluxer access is required.

### Contributing

Branch from `main` and open a pull request with a description of the change and the checks you ran. Include a regression test for bug fixes where practical. Both release checks must pass before merge.

Use fake accounts and example values in tests and issue reports. Keep `.env` files, databases, backups, browser profiles, live invite links and private community details out of commits and public issues. Report security concerns [privately](SECURITY.md).

### Automated smoke checks

From the verified branch, run `npm run build` first, then:

```sh
CHROMIUM_PATH=/usr/bin/chromium node --test e2e/smoke.test.ts
E2E_TARGET=container CHROMIUM_PATH=/usr/bin/chromium node --test e2e/smoke.test.ts
```

Both use the isolated fake Fluxer provider, not `.env`. The Linux container test needs port `8080` free; it uses a temporary Compose override to bind the app to loopback alongside the fake provider, checks the read-only root and writable `/data` owned by the non-root runtime, and removes its disposable project and volume afterward. Set `E2E_IMAGE_ID_FILE` to record the tested image ID for a local scan. The operator deploys with the standard Compose file, not the test override.

### Built-app smoke

```sh
npm run build
# .env with PUBLIC_ORIGIN=http://127.0.0.1:8080, ALLOW_INSECURE_LOCAL=true, and the matching callback registered
npm start
curl -fsS http://127.0.0.1:8080/healthz      # {"status":"ok"}
curl -fsS http://127.0.0.1:8080/readyz       # {"status":"ready"} once discovery and bot guild membership checks pass
```

Then sign in at `http://127.0.0.1:8080`, create a table, choose **Chips** or **Money**, and save both blinds. From **Invite**, copy the link and open it in a second browser profile. Press **Buy in** as the guest. From **Table master → Players**, approve the request and fund the master’s seat. Start the game and pause and resume a hand. Invite another player mid-hand and verify they can watch and join the next deal.

## Deploy with Docker Compose

Use the [operator guide](docs/operator.md#set-up-fluxer-and-the-host) to start an exact verified commit on an approved host. It covers Fluxer OAuth and bot setup, the [HTTPS reverse proxy](docs/operator.md#https-reverse-proxy), and the [upgrade and rollback procedure](docs/operator.md#upgrade-and-rollback).

### Deploy by digest

Trusted pushes to `main` or a `v*` release tag publish the tested image to GHCR as `sha-<full commit SHA>`. Every Monday at 06:11 UTC, CI pulls the pinned base and rebuilds without cached layers. It runs the same checks and publishes `rebuild-<run ID>-<attempt>` without replacing the commit tag. CI records the immutable digest in the workflow run summary (the `Publish tested image to GHCR` job). Deploy **by digest**, not by tag: a digest pins the exact bytes that were tested and scanned, and a digest can never be re-pointed.

Only builds of the current `main` head update `:latest` and `:main`. Automated updaters can check the `org.opencontainers.image.source` and `org.opencontainers.image.revision` labels and verify that both aliases resolve to the same digest before pinning it. A weekly rebuild can have a different digest from the original commit tag. Pushes of `v*` tags leave both aliases unchanged.

GHCR creates the package as private on the first successful push. To enable anonymous pulls, open the repository's **Packages** page, select `poker-night-for-fluxer`, then choose **Package settings → Change visibility → Public**.

Find the digest in the workflow run's summary page, then pin it in your deployment. Kubernetes:

```yaml
image: ghcr.io/<owner>/<repo>@sha256:digest-from-summary
```

For Docker Compose, replace the entire `build:` block in `compose.yaml` with a pinned `image:`.

```yaml
services:
  pokerbot:
    image: ghcr.io/<owner>/<repo>@sha256:digest-from-summary
```

Then run `docker compose pull && docker compose up -d`. A local rebuild does not reproduce the published digest. To roll back, follow the [operator guide](docs/operator.md#upgrade-and-rollback) and use the previous digest from its workflow summary.

### Trivy maintenance

The `Release checks` workflow downloads the Trivy binary from its GitHub release with `curl` and verifies it against a hard-coded sha256 checksum. Dependabot does not see that tarball, so bump both lines by hand in `.github/workflows/release-checks.yml`:

1. The version appears twice in the download URL (`.../download/v<VERSION>/trivy_<VERSION>_Linux-64bit.tar.gz`).
2. The checksum line feeds `sha256sum --check`: `printf '%s  %s\n' '<sha256>' "$archive"`.

Get the checksum from the Trivy release's published checksums file; never compute it from the artifact you just downloaded, or a tampered download would pass its own check.

### Backup and restore

Use the [backup and restore runbook](docs/operator.md#backup-and-restore). Never copy a live SQLite database without accounting for its WAL, or share the backup with players.

## Abuse limits

- Auth routes (`/auth/*`): a burst of 30 per client IP (a sign-in takes two requests, so ten friends behind one home router fit), refilling at 30/minute, plus a global budget. IPv6 clients share a /64 budget. A rate-limited sign-in step redirects to the page's "busy" notice.
- Mutations: a burst of 20 per user, refilling at 120/minute.
- A host with 3 or more open tables cannot create another. The server holds at most 10,000 sessions.
- Rejected requests get `429` with `Retry-After`. Request bodies are limited to 16 KiB and WebSocket messages to 4 KiB. Compressed request bodies are rejected.

These limits reduce application-level abuse; an internet-facing proxy still needs ordinary connection controls.

## Protocol

All JSON. State-changing requests need the session cookie (`__Host-pokerbot` over HTTPS, `pokerbot-local` under insecure-local) and `Origin: PUBLIC_ORIGIN`.

| Route | Purpose |
| --- | --- |
| `GET /auth/login` | Redirects to Fluxer consent. Takes no caller-supplied redirect target. |
| `GET /auth/callback` | Completes sign-in, then redirects to `/` or to `/?auth=<expired\|cancelled\|bot\|not-member\|busy\|fluxer-unavailable\|signin-failed>`. |
| `POST /auth/logout` | Deletes the session and closes its sockets (`204`). If you have a hand in progress, returns `409 confirm-sign-out` unless the body is `{ "confirm": true }`. |
| `GET /healthz` | Liveness: `{ "status": "ok" }` while the process serves, even before Fluxer discovery succeeds. |
| `GET /readyz` | Readiness: `200 { "status": "ready" }` once Fluxer discovery and bot guild membership checks pass; `503 { "status": "not-ready" }` until then. |
| `GET /api/branding` | Public instance name, logo URL and theme color for the sign-in page. Uses default branding when discovery is unavailable. |
| `GET /api/session` | `{ user: { id, name, avatar } }`, or `401 signed-out` / `403 not-member` / `503 fluxer-unavailable`. A `tableId` query parameter scopes the [outage policy](docs/operator.md#when-fluxer-is-unavailable) to that table. |
| `GET /api/tables` | `{ tables: [{ id, hostName, host, players }] }`: open tables where you have a seat. |
| `POST /api/tables` | Creates a table, seating the host at seat 1. Returns `{ tableId, invite }`. |
| `GET /api/tables/:id` | Snapshot (below). Requires a seat or an active, redeemed invite request. |
| `POST /api/tables/:id/join` | Body `{ token }`. Idempotent; returns entry status and an optional `requestId`. Redeeming a valid invite lets the requester spectate; it never assigns a seat. |
| `GET /api/tables/:id/entry-request` | Your own entry status: `none`, `waiting`, `declined`, `seated`, or `closed`. |
| `POST /api/tables/:id/invite` | Host only. Replaces the invite and returns `{ invite }`. |
| `GET /api/history` | `{ tables: [{ id, hostName, closed }] }` for current seats and players with ledger entries. |
| `GET /api/history/:id?before=&beforeHand=&beforeAdjustment=` | Authorized cash receipts and totals, completed hands, chip adjustments, and outstanding stacks for closed tables. Omit a cursor for its latest page or supply the positive integer from `next`, `nextHand`, or `nextAdjustment`. Outsiders get `404`. |
| `GET /api/history/:id/settings` | Current viewer’s host status, table closure status, and amount display settings. Same access rules as table history. |
| `POST /api/tables/:id/notifications` | Host only. `{ id, type: "invite", token }` or `{ id, type: "settlement" }` → `{ status: "pending" \| "sent" \| "unconfirmed", messageId }`. A duplicate ID with the same request returns its status without a second send; changing the request under that ID returns `409`. |
| `GET /ws/tables/:id` | WebSocket; requires `Origin`, a member session, and a seat or an active entry request. Spectators cannot issue table commands. |

Errors are `{ error, code }`. Socket messages carry the current `PROTOCOL_VERSION` from [`server/protocol.ts`](server/protocol.ts). Clients on the older protocol must reload.

- A `snapshot` includes public seats, spectators, actions, pots, and the last result; the host also receives the buy-in queue. `you` holds the viewer’s own cards, legal actions, and any reveal deadline. Another player’s hole cards are never included unless revealed.
- Clients send `{ v, type: "command", id, command }`, where `id` is 8–64 letters, digits, underscores, or hyphens. The [wire types](server/protocol.ts) define the full command set. Only the current master can issue chips, adjust a stack, change settings, manage dealing, approve or decline entry, record cash-outs or ledger corrections, transfer control, or close the table. `reveal` additionally requires the winning seat and an unexpired decision window for the specified hand.
- Initial `settings` must include `displayUnit`, `smallBlind`, and `bigBlind` together. Later commands send only the settings being changed. The server merges them into the current table settings and validates the combined result.
- The server answers `{ v, type: "ack", id, ok: true, version }` or `{ v, type: "ack", id, ok: false, code, error }`. Retrying the same ID returns the first result, also after a restart; reuse with a different payload is refused. Monetary retries are audited. An `act` for an older `handId`/`turn` is rejected as stale.
- `{ v, type: "tick", serverNow }` is sent with each heartbeat. `{ v, type: "error", code, error }` answers a malformed message or a wrong `v`.

For a cash-out correction, send `chips: 0` and the revised cash amount (which may also be zero); the recorded payout chip count is unchanged.

The client waits for an authorized socket snapshot before enabling actions. On reconnect it can retry one in-flight command with its original ID if the same turn or table version is still current; otherwise it shows the new state and asks the player to check it before acting. It never replays a queue of moves.

Close codes: `4001` signed out, `4003` no longer a community member, `4004` left the table, `4005` spectator access ended. Others mean reconnect.

## Operator acceptance (Stage 4)

Use the [live acceptance checklist](docs/operator.md#operator-acceptance-stage-4) on the owner-approved deployment. Passing CI with fake Fluxer does not complete those checks.

## Design

[Discord Poker Night](https://support-apps.discord.com/hc/en-us/articles/26502258215703-Poker-Night-FAQ) separates the felt, personal actions, and settings. [Poker Now](https://www.pokernow.com/blog/playing-poker-on-discord-tutorial-like-discord-poker-night) is a reference for private invite links and a centered board and pot; [PokerStars’ portrait layout](https://www.pokerstars.com/poker/learn/news/mobile-portrait-tables-now-available-on-pokerstars/) shows why cards and actions belong together at the bottom. Poker Night for Fluxer uses original assets, supports ten seats, and keeps a private settlement ledger.

The Table master controls issuance, like the configurable stacks in [Poker Now private games](https://www.pokernow.com/), and the journal keeps per-player movements for review, like its [Session Ledger](https://www.pokernow.com/blog/session-ledger-buy-in-buy-out-summary). Cash totals never treat live chips as money. Chip piles use automatic colors and a one-unit base so odd pots remain payable. **Settings → Table display** switches felt amounts between chips and currency.

- **React** renders the lobby and table from server snapshots in the browser only (no SSR, Server Components, or Next.js). Seat labels and controls are HTML.
- **External settlements only:** Confirm operator and participant consent, applicable laws and the Fluxer community’s rules before using real-money terms. The app records agreed amounts; it neither verifies that a payment occurred nor transfers funds.

## Security and licensing

Report security issues privately as described in [SECURITY.md](SECURITY.md).

Poker Night for Fluxer is licensed under the [MIT License](LICENSE). Keep its copyright and license notices when redistributing copies or substantial portions of the code; no visible credit in the app is required. Dependencies retain their own licenses; see [third-party notices](docs/third-party-notices.md).
