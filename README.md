# Flipnote

A flipbook messenger. Draw a short animation page by page on a sticky-note pad, add a caption to any page, play it back with pages that curl up and flip over the glue strip, and send it to a friend.

## Features

- **Let AI draw it**: type a message for a friend or family member and Claude draws an 8 to 16 page pencil flipbook that acts it out, with the words spread across the pages. The pages land in the editor, so you can change anything before sending (needs an Anthropic API key on the server)
- Five ink colours, fine and bold lines, an eraser, undo and clear
- A faint "ghost" of the previous page to help line up drawings
- Add, copy, delete and reorder pages; adjustable playback speed
- Drafts are kept in the browser automatically
- Page-flip animation with a curl, shading and the next page showing underneath, plus a soft paper sound (toggle with **Sound**). Turned off under the system "reduce motion" setting
- A received flipbook arrives closed with a cover, flips open and plays, with options to reply or remix
- Every sent flipbook gets its own link (`/#f-<id>`) that opens it without a passcode

## How it runs

`index.html` is the whole app (HTML, CSS and vanilla JS, no build step). It picks a backend when it loads:

| Where the page is | Mailbox and sending |
| --- | --- |
| Served by the Flipnote server (`server/`) | JSON API + SQLite, live mailbox over server-sent events |
| Inside a Claude artifact | The artifact database (`window.claude.use("db")`) |
| Opened as a plain file | Off; drawing and playback still work |

### Server

`server/` is a small Node server (it uses the built-in `node:sqlite`, so Node 22.13 or later; its one npm dependency is the Anthropic SDK, for AI flipbooks):

- `GET /` serves `index.html` with a strict Content-Security-Policy (the inline script is allowed by its hash)
- `GET /health` for health checks
- `GET|POST|DELETE /api/session` passcode check; sets an HttpOnly cookie
- `GET /api/flips` mailbox index (newest 60), `GET /api/events` live updates (SSE). Both need the passcode
- `POST /api/books` send a flipbook (needs the passcode). The server makes the id, so nothing can be overwritten
- `GET /api/books/:id` open one flipbook by its link (no passcode; ids are long and random)
- `POST /api/generate` `{message, pages}` makes an AI flipbook (needs the passcode). The reply streams one JSON object per line: `{"progress":n,"pages":N}` as pages are drawn, then `{"book":{fps,frames}}` or `{"error":"..."}`

### AI flipbooks

`server/generate.js` sends the message to Claude (`claude-opus-5-5` by default) with a prompt that asks for the scene as simple pencil shapes (lines, closed shapes and ellipses) on a 320×240 page, the same scene redrawn on every page with small moves between them so it animates smoothly, and the message spelled out in the captions. Structured output keeps the reply to that shape; the server turns the shapes into Flipnote strokes and validates them like any sent flipbook. If Claude declines a request, the API retries it on a fallback model (`fallbacks: "default"`); if that declines too, the visitor is asked to try different words.

Cost control: only passcode holders can generate, at most 20 flipbooks a day for the whole server (`AI_FLIPBOOKS_PER_DAY`) and 6 an hour per visitor; messages are capped at 200 characters; a generation stops if the visitor leaves the page. In testing on Opus 5.5 a flipbook took 40 to 95 seconds and cost about 10 to 25 cents (8 to 16 pages), so the default cap is at most about $5 a day. The API key stays on the server.

Data lives in `DATA_DIR/flipnote.db` (tables `books` and `flips`, with the same shapes the artifact used, plus `meta` and the daily AI counter in `counters`).

Protections for an internet-facing server: request bodies are capped at 320 KB and flipbooks at 240 KB; names, notes, captions, colours and stroke data are validated and rebuilt server-side; sends are rate-limited per visitor (6 a minute, 30 an hour by default), as are passcode tries (8 per 15 minutes) and link lookups; cross-site POSTs are refused; the oldest flipbooks are removed past `MAX_BOOKS` (2000) so the disk stays bounded.

### Run locally

```sh
npm install
cp .env.example .env     # set FLIPNOTE_PASSCODE (and ANTHROPIC_API_KEY for AI flipbooks); add PORT=3123 or DATA_DIR=./data-dev if you like
npm start                # http://localhost:3000
npm test                 # API tests (node:test)
```

## Docker + NPMplus

The container joins NPMplus's Docker network and publishes no host port; NPMplus reaches it as `http://flipnote:3000`.

On the Docker host (hedwig):

```sh
git clone https://github.com/jasongsteinmetz/flipnote.git ~/apps/flipnote
cd ~/apps/flipnote
cp .env.example .env               # set FLIPNOTE_PASSCODE (long and random); PROXY_NETWORK=proxy; ANTHROPIC_API_KEY for AI flipbooks
mkdir -p data                      # the container runs as uid 1000 ("node"), same as hedwig; elsewhere: sudo chown 1000:1000 data
docker compose up -d --build
docker compose ps                  # should show "healthy" after ~10 s
```

Then in NPMplus (admin UI on port 81), add a **Proxy Host**:

- Domain: the hostname you want (for example `flipnote.streametz.com`, with a DNS record pointing at your public IP)
- Scheme `http`, forward hostname `flipnote`, port `3000`
- Websockets support: not required (live updates use server-sent events, which pass through as normal HTTP). The server sends `X-Accel-Buffering: no` so nginx doesn't buffer them
- SSL: request a Let's Encrypt certificate, force SSL, HTTP/2 and HSTS on

Optional extra layer: an NPMplus access list on the proxy host. Note that basic auth would also block friends opening a flipbook link, so the built-in passcode is the better fit.

To update: `git pull && docker compose up -d --build`. To back up: copy `data/` (or run `sqlite3 data/flipnote.db ".backup backup.db"`).

### Settings (`.env`)

| Variable | Default | |
| --- | --- | --- |
| `FLIPNOTE_PASSCODE` | empty | Shared passcode for sending and the mailbox. Empty means no gate: only for servers the internet can't reach |
| `PROXY_NETWORK` | `proxy` | NPMplus's Docker network (compose only) |
| `TRUST_PROXY` | `1` | Use `X-Real-IP` / `X-Forwarded-*` from NPMplus for rate limits and secure cookies. Set `0` if nothing sits in front |
| `ANTHROPIC_API_KEY` | empty | Turns on AI flipbooks. Empty keeps them off |
| `AI_FLIPBOOKS_PER_DAY` / `AI_FLIPBOOKS_PER_HOUR` | `20` / `6` | Whole server per UTC day / per visitor address |
| `FLIPNOTE_MODEL` | `claude-opus-5-5` | The Claude model that draws |
| `MAX_BOOKS` | `2000` | Oldest flipbooks are removed past this |
| `SENDS_PER_MINUTE` / `SENDS_PER_HOUR` | `6` / `30` | Per visitor address |
| `PORT`, `DATA_DIR` | `3000`, `./data` | Set by the Dockerfile in the container |

Changing the passcode signs everyone out.

## Data format

```
book = { from, to, note, fps, created, frames: [ { t: "caption", s: [ { c: "#hex" | "e", w: width, p: "points" } ] } ] }
```

Points are quantised to 0.25 px and stored as base36, two characters per coordinate (four per point).
