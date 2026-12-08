# Moon+ Reader Sync Protocol

This document describes how Moon+ Reader Pro syncs reading progress and how a sync bridge interacts with it, based on [`Bryan-Rose/koreader-moonreader-sync`](https://github.com/Bryan-Rose/koreader-moonreader-sync) (commit `fbd6ac3`).

For the `.po` file grammar, field definitions, and EPUB `(chapter, char_offset)` conversion math, see [moonreader-progress.md](./moonreader-progress.md).

---

## Overview & Architecture

Moon+ Reader Pro (Android) syncs reading progress natively over **WebDAV**, storing one `.po` position file per opened book inside the cache folder of its WebDAV share:

```text
<share>/Apps/Books/.Moon+/Cache/<book file>.po
```

`koreader-moonreader-sync` integrates with Moon+ without modifying the app and without implementing a WebDAV server itself:

- Moon+ continues syncing via WebDAV as usual.
- The sync bridge mounts the WebDAV server's `.Moon+/Cache` folder directly on disk (`MOON_CACHE_DIR` → `/moon` in `docker-compose.yml`), alongside a read-only EPUB library (`LIBRARY_DIR` / `BOOKS_DIR` → `/books:ro`) and a SQLite database (`DB_PATH`, default `/data/sync.db`).
- Because the bridge writes directly into the WebDAV folder, `docker-compose.yml` runs the container under the WebDAV file owner's UID/GID (`PUID:PGID`, default `1000:1000`) so Moon+ can still overwrite `.po` files after the bridge updates them.

---

## End-to-End Sync Flow

```mermaid
sequenceDiagram
    participant Moon as "Moon+ Reader Pro"
    participant Cache as "WebDAV .Moon+/Cache/*.epub.po"
    participant Bridge as "Sync Bridge (server.py + SQLite)"
    participant Peer as "Peer Reader (KOReader)"

    Note over Moon,Peer: Moon+ Reader to Peer Reader
    Moon->>Cache: "Syncs updated .po file via WebDAV"
    loop Every POLL_SECONDS (default 10s)
        Bridge->>Bridge: "LIB.scan() refreshes EPUBs and .po index"
        Bridge->>Cache: "import_moon_files() reads *.epub.po and mtime"
        Bridge->>Bridge: "If PO_RE matches, po != stored, and mtime >= stored ts: save raw .po"
    end
    Peer->>Bridge: "GET /syncs/progress/<document>"
    Bridge->>Bridge: "Lazy translate (chapter, char_offset) -> xpointer via EPUB"
    Bridge-->>Peer: "200 OK {progress, percentage, timestamp, ...}"

    Note over Moon,Peer: Peer Reader to Moon+ Reader
    Peer->>Bridge: "PUT /syncs/progress {document, progress, percentage}"
    Bridge->>Bridge: "Resolve document -> key, translate xpointer -> (chapter, char_offset)"
    Bridge->>Cache: "Read existing <id> prefix, overwrite .po with <id>*<chapter>@0#<offset>:<pct>%"
    Bridge->>Bridge: "Save peer progress + written po string with current timestamp"
    Moon->>Cache: "Picks up updated .po on next WebDAV book sync"
```

### Direction 1: Moon+ Reader → Sync Bridge

Handled by the background `watch()` thread (`server.py:215-223`), which wakes every `POLL_SECONDS` (default `10` s):

1. Calls `LIB.scan()` to refresh the EPUB library index and `.epub.po` file mapping.
2. Calls `import_moon_files(conn)` (`server.py:94-110`), which lists all top-level `*.epub.po` files in `MOON_DIR`.
3. For each `.epub.po` file:
   - Reads the trimmed text content and filesystem modification time (`mtime = int(os.stat(path).st_mtime)`).
   - Matches content against `PO_RE` (`^(\d+)\*(\d+)@(\d+)#(\d+):([\d.]+)%`).
   - Derives the normalized book key via `moon_key(po)`.
   - Skips the file if `PO_RE` fails to match, if `row['po'] == content`, or if `row['timestamp'] > mtime`.
   - Saves the row to SQLite with `source='moon'`, `progress=content`, `percentage=float(m.group(5)) / 100`, `device='Moon+ Reader'`, `device_id='moonreader'`, `timestamp=mtime`, and `po=content`.
4. Position translation into the peer format is **lazy**: `import_moon_files()` stores the raw `.po` string, and `Handler.do_GET()` (`server.py:176-181`) calls `book.moon_to_xpointer(chapter, offset)` only when a peer requests `/syncs/progress/<document>` (returning `{}` if no matching EPUB is available in `LIBRARY_DIR`).

### Direction 2: Peer Reader → Moon+ Reader

Handled synchronously during `Handler.do_PUT()` on `/syncs/progress` (`server.py:184-203`) and `write_moon()` (`server.py:113-130`):

1. Peer pushes `{document, progress, percentage, device, device_id}`.
2. `Handler.resolve()` maps `document` to a normalized title `key` via `LIB.by_doc` (falling back to `'doc:' + document`).
3. `write_moon(key, progress, percentage)` attempts to mirror the update into Moon+'s `.po` file:
   - Looks up the existing `.po` filename (`LIB.po_for_key.get(key)`) and parsed EPUB (`LIB.book(key)`). Returns `None` if either is missing.
   - Translates the peer's position via `book.xpointer_to_moon(xpointer)`, returning `None` if the position is not an EPUB xpointer belonging to that book.
   - Reads the existing `.po` file and extracts its `<id>` prefix (`m.group(1)` if it matches `PO_RE`, else `'0'`).
   - Formats `f'{prefix}*{pos[0]}@0#{pos[1]}:{percentage * 100:.1f}%'` (always `@0`, one decimal place for percentage, no trailing newline) and overwrites the `.po` file in place.
4. Any exception raised inside `write_moon()` is caught and logged so the peer's progress update is never lost if mirroring to Moon+ fails.
5. Saves the peer update in SQLite with `source='ko'`, `timestamp=int(time.time())`, and `po` set to the written `.po` string (or `None`).
6. Moon+ Reader reads the updated `.po` file the next time it syncs that book over WebDAV.

---

## Book Discovery & Matching Protocol

`.po` files contain only a `<Title> - <Author>.epub.po` filename and position string—no EPUB UUID, OPF identifier, or file hash. The bridge correlates books across Moon+, the EPUB library, and peers during `Library.scan()` (`server.py:38-60`):

### EPUB Library Scan (`LIBRARY_DIR`)

- Recursively walks `LIBRARY_DIR` for `*.epub` files (case-insensitive extension check).
- Caches `(mtime, title_key(Book(path).title), partial_md5(path))` per EPUB path in `_seen`, skipping corrupt or unreadable EPUBs without aborting the scan.
- Populates two lookup maps:
  - `by_key`: normalized EPUB `<dc:title>` key → EPUB file path (first seen path wins via `setdefault`).
  - `by_doc`: KOReader `partial_md5` → normalized title key.

### `.po` Cache Scan (`MOON_DIR`)

- Lists top-level files in `MOON_DIR` ending with `.epub.po` (`Library.po_files()`).
- Computes `moon_key(po)` by stripping `.epub.po`, splitting once from the right on `' - '` (`rsplit(' - ', 1)[0]`), HTML-unescaping, lowercasing, and removing every character matching `[^a-z0-9]`.
- Sorts `.po` files by `mtime` ascending before setting `po_for_key[moon_key(po)] = po`, so the newest `.po` file wins when multiple `.po` filenames normalize to the same title key.
- Computes `md5(po[:-3])` (the MD5 hex digest of `<Title> - <Author>.epub`) and registers it in `by_doc` to support KOReader's filename-based document matching mode.

### Shared EPUB Requirement

Both Moon+ Reader and any peer reader must use the **same EPUB edition** as the file in `LIBRARY_DIR`. If the editions differ, spine indices, TOC boundaries, and character counts will drift between devices.

---

## State Persistence, Conflict Resolution & Loop Prevention

### SQLite State Schema

`db()` (`server.py:80-86`) stores one row per book key:

```sql
CREATE TABLE IF NOT EXISTS progress (
    key TEXT PRIMARY KEY,
    source TEXT,
    progress TEXT,
    percentage REAL,
    device TEXT,
    device_id TEXT,
    timestamp INTEGER,
    po TEXT
)
```

### Conflict Resolution & Timestamps

- **Newest timestamp wins:** `import_moon_files()` skips a `.po` file whenever `row['timestamp'] > mtime`. (Because the check is strict `>`, an equal-second `mtime` with changed `.po` content is still imported.)
- **Timestamp source:** Freshness for Moon+ updates comes from the `.po` file's **filesystem `mtime`**, not from the `<id>` prefix inside the file. `<id>` is treated as an opaque per-install constant and preserved verbatim across writes.

### Echo / Write-Back Loop Prevention

Overwriting `<book>.epub.po` in `write_moon()` updates its filesystem `mtime`. Without tracking what the server itself wrote, the next poll would treat that file as a newer Moon+ change.

To prevent bounce-back loops (`server.py:107, 196-202`; verified in `test_sync.py:115-117`):

- When `do_PUT()` writes a `.po` file, it stores the exact written string in `progress.po`.
- On subsequent polls, `import_moon_files()` checks `row['po'] == content` and skips the file when its content matches what is already stored.

---

## Lifecycle Constraints & Protocol Gaps

- **No cold-start `.po` creation:** Moon+ must open a book at least once to create its `.po` file, establishing both the exact punctuation-stripped filename and the install's `<id>` prefix. Until that file exists, `write_moon()` returns `None` and progress is stored only for peer-to-peer sync.
- **EPUB-only:** Only `*.epub.po` files are processed; PDFs and other formats never trigger `.po` import or write-back.
- **Eventual consistency & polling latency:** In `koreader-moonreader-sync`, Moon+ updates are discovered on a polling loop (`POLL_SECONDS`, default `10` s), and peer updates reach Moon+ only when Moon+ next syncs that book via WebDAV. (A bridge that embeds its own WebDAV server can process incoming `.po` updates on WebDAV `PUT` rather than polling the filesystem.)
- **Unobserved WebDAV wire protocol:** Because `koreader-moonreader-sync` interacts with `.Moon+/Cache/` through the mounted filesystem rather than implementing WebDAV HTTP handlers, it does **not** document the specific WebDAV HTTP methods (`PROPFIND`, `GET`, `PUT`, `MKCOL`, `LOCK`/`UNLOCK`), headers, or `ETag`/`Last-Modified` behaviors issued by Moon+ Reader Pro—only that replacing a `.po` file on disk while preserving its `<id>` prefix and updating `mtime` causes Moon+ to pick up the new position on its next sync.
