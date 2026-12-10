# Moon+ Reader to CrossPoint Sync Bridge Specification

This specification defines the architecture, configuration, protocol mappings, and behavioral requirements for `moonreader-crosspoint-bridge`, a Node.js and TypeScript WebDAV v2 bridge server that synchronizes reading progress between **Moon+ Reader Pro** and **CrossPoint Sync** without requiring a local EPUB library.

## 1. Overview & Scope

Moon+ Reader Pro synchronizes reading positions over WebDAV using `.po` cache files, while CrossPoint Sync exposes an HTTP/JSON API based on the KOSync protocol and an extended progress-listing endpoint. This server bridges the two protocols by exposing an authenticated WebDAV virtual filesystem backed by CrossPoint Sync API calls and a lightweight local state store.

### Scope

- Exposing an authenticated WebDAV v2 endpoint for Moon+ Reader Pro clients.
- Translating WebDAV `PROPFIND`, `GET`, `HEAD`, and `PUT` operations on `.po` files to and from CrossPoint Sync API endpoints.
- Matching Moon+ `.po` filenames to CrossPoint `document` identifiers without local EPUB files.
- Persisting non-`.po` files (such as `.an` annotations) and local bridge metadata on disk.

### Non-Goals

- Parsing local EPUB archives or resolving character-level DOM XPaths.
- Providing built-in TLS termination (handled externally by a reverse proxy or VPN).
- Deleting remote CrossPoint progress records when a `.po` file is deleted over WebDAV.

### Normative Conventions

The key words `MUST`, `MUST NOT`, `SHOULD`, `SHOULD NOT`, and `MAY` in this document are to be interpreted as requirements for conforming implementations.

---

## 2. System Architecture & Dependencies

### Runtime & Core Packages

- **Runtime:** Node.js v22.13+ (using built-in `fetch`, `node:sqlite`, `node:crypto`, `node:fs`, and `node:path`).
- **WebDAV Engine:** [`webdav-server`](https://www.npmjs.com/package/webdav-server) (`v2` API).
- **Configuration Loader:** `dotenv`.

### Module Responsibilities

| Module | Symbol / File | Responsibility |
| --- | --- | --- |
| Entrypoint | `src/index.ts` | Loads configuration, bootstraps default user & legacy migration, wires dependencies, starts the HTTP/WebDAV server, and handles `SIGINT` / `SIGTERM` shutdown. |
| Configuration | `loadConfig` (`src/config.ts`) | Merges `.env` and `process.env`, enforces precedence, validates types and ranges. |
| WebDAV Server | `createBridgeWebDAVServer` (`src/webdav/server.ts`) | Configures HTTP Basic Auth, root path privileges, request depth limits, and request logging. |
| Virtual Filesystem | `BridgeFileSystem` (`src/webdav/filesystem.ts`) | Routes WebDAV operations on `.po` files to CrossPoint Sync and non-`.po` resources to `DATA_DIR/files/<user_id>`. |
| CrossPoint Client | `CrossPointClient` (`src/crosspoint/client.ts`) | Authenticates and communicates with CrossPoint Sync endpoints, including paginated listing cache and invalidation. |
| `.po` Codec | `src/moonreader/po.ts` | Parses and formats `.po` payloads, decodes HTML entities, and extracts normalized title keys and metadata. |
| Position Mapper | `src/moonreader/position.ts` | Translates between Moon+ `.po` coordinates and CrossPoint/KOSync progress strings. |
| State Store | `BridgeStore` (`src/state/store.ts`, `src/state/schema.ts`) | Persists multi-user `users`, `books`, and `po_dirs` records in SQLite (`DATA_DIR/bridge.db`) and guards per-user local file paths. |

### Request Flow

```mermaid
sequenceDiagram
    participant Moon as "Moon+ Reader Pro"
    participant DAV as "WebDAV Server + BridgeFileSystem"
    participant Store as "BridgeStore (bridge.db)"
    participant CP as "CrossPoint Sync API"

    Note over Moon,CP: Directory Listing (PROPFIND)
    Moon->>DAV: "PROPFIND /Apps/Books/.Moon+/Cache (Depth: 1)"
    DAV->>CP: "GET /api/v1/progress?limit=500[&cursor=...]"
    CP-->>DAV: "Paginated CrossPointProgressItem[]"
    DAV->>Store: "Map items to virtual .po filenames"
    DAV-->>Moon: "207 Multi-Status (.po entries + local files)"

    Note over Moon,CP: Reading Progress (GET / HEAD)
    Moon->>DAV: "GET /Apps/Books/.Moon+/Cache/<book>.po"
    DAV->>Store: "Resolve .po basename -> document ID"
    DAV->>CP: "GET /syncs/progress/{document}"
    CP-->>DAV: "{ progress, percentage, timestamp, ... }"
    DAV-->>Moon: "200 OK (<id>*<chapter>@<n>#<offset>:<pct>%)"

    Note over Moon,CP: Writing Progress (PUT)
    Moon->>DAV: "PUT <any-dir>/<book>.po"
    DAV->>DAV: "Validate PO_RE and parse coordinates"
    DAV->>Store: "Resolve existing document ID or md5(bookFilename)"
    DAV->>CP: "PUT /syncs/progress { document, progress, percentage, metadata }"
    CP-->>DAV: "200 OK { document, timestamp }"
    DAV->>Store: "Record BookRecord, moonId, and parent poDir"
    DAV-->>Moon: "200 OK / 201 Created"
```

---

## 3. Configuration & Secrets

Configuration values are loaded at startup from a `.env` file in the current working directory (`process.cwd()`) and from process environment variables (`process.env`).

### Precedence & Validation Rules

1. **Precedence:** Explicit environment variables (`process.env` entries whose value is not `undefined`) MUST take precedence over values defined in `.env`. A missing `.env` file (`ENOENT`) MUST NOT cause startup to fail if all required variables are provided via `process.env`.
2. **Required variables:** `WEBDAV_USERNAME`, `WEBDAV_PASSWORD`, `CROSSPOINT_USERNAME`, and `CROSSPOINT_PASSWORD` MUST be present and non-empty after trimming whitespace.
3. **Numeric bounds:**
   - `PORT` MUST parse as an integer in `[0, 65535]`.
   - `PROGRESS_CACHE_TTL_MS` MUST parse as an integer in `[0, Number.MAX_SAFE_INTEGER]`.
4. **Normalization:**
   - Trailing `/` characters are stripped from `CROSSPOINT_URL`.
   - `DATA_DIR` is resolved to an absolute filesystem path via `path.resolve`.

### Configuration Reference

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `WEBDAV_USERNAME` | Yes | — | Username for inbound WebDAV HTTP Basic Authentication. |
| `WEBDAV_PASSWORD` | Yes | — | Password for inbound WebDAV HTTP Basic Authentication. |
| `CROSSPOINT_USERNAME` | Yes | — | CrossPoint Sync account username sent in `x-auth-user`. |
| `CROSSPOINT_PASSWORD` | Yes | — | CrossPoint Sync account password; MD5-hashed as `x-auth-key`. |
| `CROSSPOINT_URL` | No | `https://sync.crosspointreader.com` | Base URL of the upstream CrossPoint Sync server. |
| `CROSSPOINT_DEVICE` | No | `MoonReader+` | Device name sent in `PUT /syncs/progress` payloads. |
| `CROSSPOINT_DEVICE_ID` | No | `moonreader-crosspoint-bridge` | Device identifier sent in `PUT /syncs/progress` payloads. |
| `PORT` | No | `1900` | TCP port on which the WebDAV HTTP server listens. |
| `HOST` | No | `0.0.0.0` | Network interface / hostname bound by the WebDAV server. |
| `DATA_DIR` | No | `./data` | Root directory for `bridge.db` (SQLite) and per-user `files/<user_id>/` storage. |
| `PROGRESS_CACHE_TTL_MS` | No | `5000` | In-memory cache TTL (in milliseconds) for `GET /api/v1/progress` listings (`0` disables caching). |
| `NODE_ENV` | No | `production` | Runtime environment (`development` enables detailed WebDAV and filesystem error logs on `stderr`). |

---

## 4. Authentication & Security

### Inbound WebDAV Authentication

- The server MUST enforce HTTP Basic Authentication (`requireAuthentification: true`) using the realm `MoonReader CrossPoint Bridge`.
- A single user account is registered from `WEBDAV_USERNAME` and `WEBDAV_PASSWORD` with `['all']` privileges on `/`.
- Requests missing credentials or providing invalid credentials MUST be rejected with HTTP `401 Unauthorized`.

### Outbound CrossPoint Authentication

Every upstream request to CrossPoint Sync MUST include the following headers:

| Header | Value |
| --- | --- |
| `x-auth-user` | `CROSSPOINT_USERNAME` |
| `x-auth-key` | Lowercase hexadecimal MD5 digest of `CROSSPOINT_PASSWORD` (UTF-8) |
| `Content-Type` | `application/json` |

The client also exposes `checkAuth()`, which issues `GET /users/auth` with these headers to verify credentials against CrossPoint Sync.

### Path Traversal Protection

When resolving any WebDAV path to local disk under `DATA_DIR/files/<user_id>`, `BridgeStore.resolveLocalFilePath(userId, webdavPath)` MUST validate `userId` as a positive integer, normalize separators, reject any `.` or `..` path segments, and verify that the resolved absolute path remains strictly inside `DATA_DIR/files/<user_id>`.

### Transport Security

The server listens over plain HTTP (`http://`). Deployments reachable outside a trusted local network SHOULD be placed behind a TLS-terminating reverse proxy or VPN tunnel.

---

## 5. WebDAV to CrossPoint Protocol Mapping

### Method Mapping Summary

| WebDAV Operation | Target Resource | Upstream CrossPoint Endpoint | Bridge Behavior |
| --- | --- | --- | --- |
| `PROPFIND` | `.po` directory | `GET /api/v1/progress?limit=500` | Merges local disk entries, virtual subdirectories, and synthesized `.po` files from CrossPoint. |
| `PROPFIND` | Virtual ancestor directory | None (or disk stat) | Exposes child virtual directories and any local files/directories. |
| `GET` / `HEAD` | `*.po` file | `GET /syncs/progress/{document}` | Resolves `document` ID, fetches KOSync progress, and renders `.po` text. |
| `PUT` | `*.po` file | `PUT /syncs/progress` | Auto-creates intermediate directories, validates `PO_RE`, pushes KOSync update, and persists state. |
| `MKCOL` / `PUT` / `GET` | Non-`.po` file or dir | None | Stored and served locally under `DATA_DIR/files/<user_id>`. |
| `DELETE` | `*.po` file | None | Removes user's `books` entry from `bridge.db`; does not modify CrossPoint Sync. |
| `DELETE` | Non-`.po` file or dir | None | Deletes local resource under `DATA_DIR/files/<user_id>` (rejects virtual-only directories). |

### Virtual Directory Model

- The bridge treats `/Apps/Books/.Moon+/Cache` and `/.Moon+/Cache` as default `.po` directories (matched case-insensitively), along with every parent directory recorded per user in `bridge.db` (`po_dirs` table) after a `.po` write.
- Any ancestor path leading to a `.po` directory (including `/`) is exposed as a virtual directory for `PROPFIND` traversal.
- `WebDAVServer` is configured with `maxRequestDepth: 1`.

### `PROPFIND` (Directory Listing & Properties)

1. When listing a `.po` directory, `BridgeFileSystem` merges:
   - Existing entries on disk under `DATA_DIR/files/<user_id>/<dir>`,
   - Virtual child directory names along paths to known `.po` directories, and
   - Virtual `.po` filenames derived from `CrossPointClient.listAllProgress()`.
2. `listAllProgress()` paginates `GET /api/v1/progress?limit=500`, following `next` cursors until `next` is `null` or a previously seen cursor repeats. Concurrent calls share a single in-flight promise, and results are cached in memory for `PROGRESS_CACHE_TTL_MS` ms (when `> 0`).
3. Virtual `.po` filenames for each `CrossPointProgressItem` are generated in priority order:
   1. Previously recorded `po_filename` in `bridge.db` (`books` table) for `(user_id, item.document)`.
   2. `path.posix.basename(item.filename)` (appending `.po` unless it already ends with `.po`).
   3. Sanitized `<title> - <author>.epub.po` (or `<title>.epub.po` when `author` is absent), stripping `[\\/:*?"<>|']` and collapsing whitespace.
   4. Fallback `<item.document>.epub.po`.
4. Virtual `.po` resource properties:
   - **MIME type:** `text/plain; charset=utf-8` (all non-`.po` files report `application/octet-stream`).
   - **Last-Modified:** `item.timestamp * 1000` (falling back to local `BookRecord.updatedAt * 1000` if present).
   - **ETag:** `"<md5(document:timestamp:percentage)>"`.
   - **Size:** UTF-8 byte length of the rendered `.po` string.

### `GET` and `HEAD` (Reading Progress)

1. `BridgeFileSystem` verifies that the parent directory is a virtual directory or exists on disk, then resolves the `.po` basename to a CrossPoint `document` ID using the matching rules in [Section 6](#6-document-matching--filename-normalization).
2. It requests `GET /syncs/progress/{document}` (KOSync-compatible endpoint) using URL-encoded `document`.
3. If no `document` ID matches, or if the upstream payload is missing a string `progress` or numeric `percentage`, the server returns `404 Not Found`.
4. The rendered `.po` buffer is memoized per HTTP `IncomingMessage` (`WeakMap`) so `HEAD`/`GET` size calculation (`_size`) and body streaming (`_openReadStream`) return identical bytes with a single upstream `GET` request.

### `PUT` (Writing Progress)

1. When creating a `.po` file (`BridgeFileSystem.create`), missing intermediate directories are created automatically (`createIntermediates: true`), and the path is tracked in `pendingPoCreates` until the write completes or aborts.
2. On write stream completion, `handlePoWrite()` trims and parses the UTF-8 payload against `PO_RE`:
   ```regex
   ^(\d+)\*(\d+)@(\d+)#(\d+):([\d.]+)%
   ```
   If `PO_RE` does not match or the percentage is not finite, the write MUST fail with HTTP `403` (`webdav.Errors.IllegalArguments`) without calling CrossPoint Sync.
3. The parent directory is recorded in `po_dirs` for `user_id` and created under `DATA_DIR/files/<user_id>`.
4. The bridge resolves an existing CrossPoint `document` ID (via `resolveDocumentForPo`) or computes `md5(<book filename without .po>)` if the book is unseen.
5. It calls `PUT /syncs/progress` (KOSync-compatible endpoint) with:
   ```json
   {
     "document": "<resolved-document-id>",
     "progress": "moonreader:<chapter>@<n>#<char_offset>",
     "percentage": 0.555,
     "device": "<CROSSPOINT_DEVICE>",
     "device_id": "<CROSSPOINT_DEVICE_ID>",
     "metadata": {
       "filename": "<Title - Author.epub>",
       "title": "<Title>",
       "authors": "<Author>"
     }
   }
   ```
   (`metadata.authors` is omitted when no author segment is parsed from the filename.)
6. On success, `CrossPointClient.putProgress()` invalidates the cached `listAllProgress()` response, and `BridgeStore.recordBook()` atomically upserts the `BookRecord` and parent `po_dirs` row in `bridge.db`.

### Non-`.po` Resources & `DELETE`

- Non-`.po` files (e.g., `.an` annotation files) and directories created via `MKCOL` or `PUT` are stored directly under `DATA_DIR/files/<user_id>` without contacting CrossPoint Sync.
- `DELETE` on a `.po` path deletes matching entries for the user from `bridge.db` and clears in-memory resource metadata; it MUST NOT send a delete request to CrossPoint Sync.
- `DELETE` on a virtual-only directory (not backed by `DATA_DIR/files/<user_id>`) returns `InvalidOperation`.

---

## 6. Document Matching & Filename Normalization

Because the bridge operates without local EPUB files, it cannot compute binary `partialMD5` hashes directly. Instead, it parses `.po` filenames and correlates them against CrossPoint metadata and local state.

### `.po` Filename Parsing (`parsePoFilename`)

Given a `.po` basename (e.g., `Foundryside - Robert Jackson Bennett.epub.po`):

1. Strip the trailing `.po` (case-insensitive) to obtain `bookFilename` (`Foundryside - Robert Jackson Bennett.epub`).
2. If `bookFilename` ends with a known book extension (`.epub`, `.pdf`, `.mobi`, `.azw3`, `.azw`, `.fb2`, `.txt`, `.cbz`, `.cbr`, `.djvu`, `.rtf`, `.docx`, `.html`, `.htm`), strip that extension to form the stem.
3. Split on the last occurrence of `' - '`: the left side is `title`, and the right side (if non-empty) is `author` (otherwise `null`).
4. Compute `titleKey` by decoding HTML character references (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`, `&copy;`, and numeric `&#...;` / `&#x...;`), lowercasing, and stripping all characters matching `[^a-z0-9]`.

### Document ID Resolution Precedence

`BridgeStore.resolveDocumentForPo(userId, poBasename, items)` evaluates candidates in strict order:

1. **Recorded `.po` filename:** Case-insensitive exact match against `books.po_filename` in `bridge.db` for `user_id`.
2. **CrossPoint `filename`:** Case-insensitive exact match against `path.posix.basename(item.filename)` (with `.po` appended if absent).
3. **Synthetic `<document>` filename:** Lowercased `.po` basename starts with `<item.document>.`.
4. **CrossPoint `titleKey`:** Non-empty `parsedPo.titleKey` matches `titleKey(item.title)` or `parsePoFilename(item.filename).titleKey`.
5. **Local `titleKey`:** Non-empty `parsedPo.titleKey` matches `books.title_key` in `bridge.db` for `user_id`.

If steps 1–5 return `null`:
- **`GET` / `HEAD` / `PROPFIND`:** The `.po` file does not exist (`404 Not Found`).
- **`PUT`:** The bridge generates a deterministic fallback `document` ID using `md5(bookFilename)`, matching KOReader/CrossPoint filename-hashing mode.

---

## 7. Position Format Translation

For the complete Moon+ `.po` grammar and EPUB chapter-offset semantics, see [Moon+ Reader `.po` Sync File Format](./moonreader-progress.md).

### Moon+ `.po` → CrossPoint Sync

Given a parsed `.po` record (`<id>*<chapter>@<n>#<char_offset>:<percent>%`):

- `progress` is encoded losslessly as `moonreader:<chapter>@<n>#<char_offset>`.
- `percentage` is normalized to `[0, 1]` via `clamp(Number((percent / 100).toFixed(6)), 0, 1)`.
- `<id>` is stored locally in `BookRecord.moonId` so subsequent reads preserve the Moon+ install identifier.

### CrossPoint Sync → Moon+ `.po`

Given a CrossPoint progress payload (`{ progress, percentage }`) and optional stored `moonId`:

1. **Moon+ round-trip (`^moonreader:(\d+)@(\d+)#(\d+)$`):** Restores `chapter`, `unknownN`, and `charOffset` verbatim.
2. **KOReader / CrossPoint XPointer (`^\/body(?:\[1\])?\/DocFragment(?:\[(\d+)\])?(?=[/.]|$)`):** Maps 1-based `DocFragment[N]` (defaulting to `1` when `[N]` is omitted) to `chapter = Math.max(0, N - 1)`, with `unknownN = 0` and `charOffset = 0`.
3. **Any other `progress` string:** Defaults to `chapter = 0`, `unknownN = 0`, and `charOffset = 0`.

The `.po` output is formatted with no trailing newline as:

```text
<id>*<chapter>@<n>#<char_offset>:<percent>%
```

where `<id>` uses `moonId` if strictly numeric (`/^\d+$/`) or `'0'` otherwise, and `<percent>` is `clamp(percentage, 0, 1) * 100` formatted with one decimal place (`toFixed(1)`).

---

## 8. Local State Persistence

`BridgeStore` manages two paths inside `DATA_DIR`:

- `DATA_DIR/files/<user_id>/`: Per-user backing directory for non-`.po` files and created directory trees.
- `DATA_DIR/bridge.db`: SQLite database managed via Node.js's built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, and schema version `PRAGMA user_version = 1`.

### SQLite Schema (`bridge.db`)

```sql
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  crosspoint_username TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS books (
  user_id INTEGER NOT NULL,
  document TEXT NOT NULL,
  po_filename TEXT NOT NULL COLLATE NOCASE,
  moon_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  last_path TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, document),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS po_dirs (
  user_id INTEGER NOT NULL,
  dir_path TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (user_id, dir_path),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

### Legacy Migration

On startup, `store.migrateLegacyState(defaultUser.id)` performs a one-time migration when legacy state is present:
1. If `bridge.db` was newly initialized (`user_version` was `0`), any pre-existing entries in `DATA_DIR/files/` (other than `<user_id>`) are moved into `DATA_DIR/files/<user_id>/`.
2. If `DATA_DIR/bridge-state.json` exists, its `books` and `poDirs` entries are imported into `bridge.db` under `defaultUser.id` in a transaction, and `bridge-state.json` is renamed to `bridge-state.json.migrated`.

---

## 9. Error Handling & Lifecycle

- **Startup:** Configuration errors (missing required variables, invalid integers, out-of-range `PORT` or `PROGRESS_CACHE_TTL_MS`) log to `stderr` and terminate the process with exit code `1`.
- **Shutdown:** Receiving `SIGINT` or `SIGTERM` invokes `webdavHandle.stop()`, closes the SQLite database via `store.close()`, and exits with code `0`.
- **Upstream API Errors:** Non-2xx HTTP responses from CrossPoint Sync raise `CrossPointApiError` containing HTTP `status`, request `url`, and response `body`, which propagates to the WebDAV response handler.
- **Request Logging:** Each completed WebDAV request is logged via `console.log` in the format:
  ```text
  [webdav] <METHOD> <URL> -> <STATUS>
  ```
- **Development Error Logging:** When `NODE_ENV` is `development`, failed WebDAV requests (status `>= 400`, `setCodeFromError` errors, and HTTP server/client errors) and unexpected `BridgeFileSystem` errors are logged to `stderr` via `console.error` with the `[webdav:error]` prefix.

---

## 10. Known Limitations

1. **No character-level EPUB offset resolution:** Without local EPUB files, CrossPoint XPointer coordinates map only to 0-based `chapter` (`DocFragment[N] - 1`) with `char_offset = 0`; Moon+ Reader relies on `<percent>` when syncing from CrossPoint, while Moon+-to-Moon+ round-trips preserve `moonreader:` coordinates losslessly.
2. **Metadata dependency for `partialMD5` matching:** When CrossPoint Reader identifies books by binary `partialMD5`, **Send Metadata** SHOULD be enabled in CrossPoint Reader so `GET /api/v1/progress` returns `filename`, `title`, and `authors` for automatic matching.
3. **No remote delete propagation:** Deleting a `.po` file via WebDAV clears local bridge state only and leaves CrossPoint Sync progress intact.
4. **Plain HTTP listener:** TLS must be provided externally when exposing the server outside a trusted LAN.

---

## 11. References

- [Moon+ Reader `.po` Sync File Format](./moonreader-progress.md)
- [Moon+ Reader Sync Protocol](./moonreader-sync-protocol.md)
- [CrossPoint Sync API Documentation](https://github.com/crosspoint-reader/crosspoint-sync/blob/1e23a9a70879b0fe3b52dc2c71b145f132b98836/docs/API.md)
- [`webdav-server` on npm](https://www.npmjs.com/package/webdav-server)
