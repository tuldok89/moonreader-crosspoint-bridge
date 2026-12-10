# moonreader-crosspoint-bridge

A Node.js + TypeScript WebDAV bridge server that synchronizes reading progress between **Moon+ Reader Pro** (WebDAV `.po` files) and **CrossPoint Sync** (`https://sync.crosspointreader.com` or self-hosted `crosspoint-sync`), without requiring a local EPUB library.

## How It Works

The server exposes an authenticated WebDAV v2 endpoint using [`webdav-server`](https://www.npmjs.com/package/webdav-server) backed by a virtual filesystem:

- **`PROPFIND`** on `/.Moon+/Cache`, `/Apps/Books/.Moon+/Cache`, or any directory where Moon+ has previously written `.po` files queries CrossPoint's paginated `GET /api/v1/progress` endpoint and lists synced books as `.po` files.
- **`GET`** on any `*.po` file fetches `GET /syncs/progress/{document}` from CrossPoint and formats the Moon+ position string (`<id>*<chapter>@0#<char_offset>:<percent>%`).
- **`PUT`** on any `*.po` path (auto-creating missing intermediate directories) parses the Moon+ `.po` payload, remembers Moon+'s install `<id>` prefix and path in `DATA_DIR/bridge.db` (SQLite), and pushes the update to CrossPoint via `PUT /syncs/progress` with `moonreader:<chapter>@<n>#<char_offset>`, normalized `percentage` (`0`–`1`), and parsed book `metadata`.
- **Non-`.po` files** (such as `.an` annotations and directories) are stored locally per user under `DATA_DIR/files/<user_id>` without touching CrossPoint.

### Document Matching

Because there is no local EPUB folder to compute binary `partialMD5` hashes from, the bridge resolves a `.po` filename to a CrossPoint `document` ID in this order:

1. Previously recorded `.po` filename for the user in `DATA_DIR/bridge.db` (`books` table).
2. Exact filename or normalized title (`titleKey`) match against CrossPoint's `GET /api/v1/progress` metadata (reusing CrossPoint's existing `document` hash regardless of whether CrossPoint used binary or filename hashing).
3. Fallback to `md5(<book filename without .po>)` (matching CrossPoint/KOReader's filename-hashing mode) when the book is not yet present on CrossPoint.

> **Legacy migration:** If an existing `DATA_DIR/bridge-state.json` or flat `DATA_DIR/files/` directory is present on startup, it is automatically imported once into `DATA_DIR/bridge.db` and `DATA_DIR/files/<user_id>/` for the configured default user, and `bridge-state.json` is renamed to `bridge-state.json.migrated`.

## Quick Start

### Prerequisites

- Node.js (v22.13+ with built-in `fetch` and `node:sqlite`; developed on Node v26)
- npm

### Install & Configure

```sh
npm install
cp .env.example .env
```

Edit `.env` with your WebDAV and CrossPoint credentials, then start the server:

```sh
# Development (auto-reload via tsx)
npm run dev

# Or build and run compiled JS
npm run build
npm start
```

## Configuration

Settings are loaded from `.env` and `process.env`. **Explicit environment variables always take precedence over `.env`.**

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `WEBDAV_USERNAME` | Yes | — | HTTP Basic Auth username for Moon+ Reader WebDAV |
| `WEBDAV_PASSWORD` | Yes | — | HTTP Basic Auth password for Moon+ Reader WebDAV |
| `CROSSPOINT_USERNAME` | Yes | — | CrossPoint Sync account username |
| `CROSSPOINT_PASSWORD` | Yes | — | CrossPoint Sync account password (hashed with MD5 as `x-auth-key`) |
| `CROSSPOINT_URL` | No | `https://sync.crosspointreader.com` | Base URL of your CrossPoint Sync server |
| `CROSSPOINT_DEVICE` | No | `MoonReader+` | `device` name sent in `PUT /syncs/progress` |
| `CROSSPOINT_DEVICE_ID` | No | `moonreader-crosspoint-bridge` | `device_id` sent in `PUT /syncs/progress` |
| `PORT` | No | `1900` | WebDAV HTTP listening port |
| `HOST` | No | `0.0.0.0` | Network interface to bind |
| `DATA_DIR` | No | `./data` | Directory for `bridge.db` (SQLite) and per-user non-`.po` files (`DATA_DIR/files/<user_id>`) |
| `PROGRESS_CACHE_TTL_MS` | No | `5000` | In-memory cache TTL (ms) for `GET /api/v1/progress` listings |
| `NODE_ENV` | No | `production` | Runtime environment; enables detailed WebDAV/bridge error logs when set to `development` |

## Client Setup

### Moon+ Reader Pro

1. Open a book → menu → **Miscellaneous** → enable **Sync reading positions via Dropbox/WebDav**.
2. Open the WebDAV settings and enter:
   - **URL:** `http://<your-server-ip>:1900/`
   - **Username / Password:** `WEBDAV_USERNAME` / `WEBDAV_PASSWORD`

### CrossPoint Reader

- Enable **Send Metadata** in CrossPoint Sync settings so CrossPoint includes `filename`, `title`, and `authors` on sync—allowing the bridge to match books by filename/title automatically even when CrossPoint uses binary `partialMD5`.

## Development & Testing

```sh
npm run typecheck   # Type-check with tsc --noEmit
npm run build       # Compile TypeScript to dist/
npm test            # Run unit and WebDAV integration tests (tsx --test)
```

## Known Limitations

- **No local EPUB offset resolution:** Without local EPUB files:
  - **CrossPoint → Moon+:** KOReader `/body/DocFragment[N]...` XPointers map to 0-based `chapter = N - 1` and `char_offset = 0` alongside the exact `percentage` (non-XPath progress strings map to chapter `0`, offset `0`).
  - **Moon+ → CrossPoint:** Coordinates are encoded as `moonreader:<chapter>@<n>#<char_offset>` alongside `percentage`. CrossPoint seeks using `percentage`, while subsequent Moon+ reads restore the exact `moonreader:` coordinates losslessly.
- **No built-in TLS:** The server listens over plain HTTP (`http://`). Place it behind a reverse proxy or VPN (e.g., Caddy, Nginx, Tailscale) if exposing it outside a trusted LAN.

## Documentation

- [Bridge Server Specification](docs/spec.md)
- [Moon+ `.po` File Format](docs/moonreader-progress.md)
- [Moon+ Sync Protocol](docs/moonreader-sync-protocol.md)

## License

BSD 3-Clause License. See [LICENSE.txt](LICENSE.txt).
