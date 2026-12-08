# Moon+ Reader `.po` Sync File Format

This document describes the Moon+ Reader Pro `.po` reading-progress file format and its EPUB position-mapping semantics as implemented in [`Bryan-Rose/koreader-moonreader-sync`](https://github.com/Bryan-Rose/koreader-moonreader-sync) (commit `fbd6ac3`).

> [!NOTE]
> Moon+ Reader's `.po` format is undocumented. The behavior documented here was reverse-engineered from real `.po` files and verified against live Moon+ Reader sync behavior in the reference implementation rather than taken from an official specification.

## Scope

- **Supported format:** EPUB books only (`*.epub.po`).
- **Unsupported:** PDFs and books that Moon+ Reader has never opened (which do not yet have a `.po` file).

---

## Storage Path & File Naming

### Sync Directory Location

Moon+ Reader syncs position files to its WebDAV cache folder:

```text
<share>/Apps/Books/.Moon+/Cache/<book file>.po
```

Relative to the Moon+ sync root, each position file lives at `.Moon+/Cache/<book file>.po`.

### Filename Convention & Matching

Only files ending with `.epub.po` are processed (`Library.po_files()` in `server.py`).

Moon+ names `.po` files using the pattern:

```text
<Title> - <Author>.epub.po
```

For example:

```text
Test Books Title - Some Author.epub.po
```

Because Moon+ strips punctuation when constructing filenames, the reference implementation matches `.po` files to library EPUBs via normalized title keys (`moon_key()` in `server.py` and `title_key()` in `epub.py`):

1. Strip the `.epub.po` suffix.
2. Split once from the right on `' - '` (`rsplit(' - ', 1)[0]`) to isolate the title portion.
3. HTML-unescape the string, lowercase it, and strip every character matching `[^a-z0-9]` (ASCII letters and digits only).

For example, an EPUB whose OPF `<dc:title>` is `Test: Book&#39;s Title` unescapes to `Test: Book's Title` and normalizes to `testbookstitle`, matching `Test Books Title - Some Author.epub.po`.

Additional naming and discovery rules in `Library.scan()` (`server.py`):

- **Duplicate title tie-breaking:** `.epub.po` files are sorted by filesystem `mtime` ascending before populating `po_for_key`, so when multiple `.po` files normalize to the same title key, the newest file wins.
- **Filename hash indexing:** The `.po` filename without its `.po` suffix (`po[:-3]`, i.e., `<Title> - <Author>.epub`) is MD5-hashed and indexed in `by_doc` to support KOReader's filename-based document matching mode.
- **Lifecycle:** Moon+ creates a book's `.po` file when the book is first opened. The reference implementation never creates `.po` files from scratch (`write_moon()` returns `None` if no existing `.po` file is present for the book, because it requires Moon+'s exact filename and existing `<id>` prefix).

---

## File Content Syntax

Each `.po` file is a single-line plain-text file (trimmed with `.strip()` on read; written without a trailing newline by `write_moon()`).

### Grammar

```text
<id>*<chapter>@<n>#<char_offset>:<percent>%
```

### Parsing Regex

The reference implementation parses file contents with `PO_RE` (`server.py:24`) using `re.match`:

```regex
^(\d+)\*(\d+)@(\d+)#(\d+):([\d.]+)%
```

> [!NOTE]
> `PO_RE` is anchored at the start of the string with `^`, not at the end with `$`.

### Examples

From `test_sync.py`:

```text
1700000000000*2@0#105:40.0%
1700000000000*3@0#107:90.0%
```

---

## Field Reference

| Capture Group | Field | Pattern | Semantics on Read | Semantics on Write |
| --- | --- | --- | --- | --- |
| Group 1 | `<id>` | `\d+` | Opaque numeric prefix treated as constant per install (test fixtures use a 13-digit number such as `1700000000000`). | Reads the existing `.po` file and preserves `group(1)` verbatim; falls back to `'0'` if the existing file does not match `PO_RE`. |
| Group 2 | `<chapter>` | `\d+` | 0-based integer index into Moon+ chapter segments (`Book.bounds`). Clamped to `[0, len(bounds) - 1]`. | Written as the 0-based chapter segment index `c` computed from the EPUB spine position. |
| Group 3 | `<n>` | `\d+` | Parsed as digits (`\d+`) and ignored. | Always written as `0` (`@0`). |
| Group 4 | `<char_offset>` | `\d+` | 0-based integer character offset into the `<chapter>` segment's `<body>` text. | Written as the segment-relative character offset `offset`. |
| Group 5 | `<percent>` | `[\d.]+` + `%` | Reading progress in `0.0`–`100.0`; converted to `0.0`–`1.0` via `float(m.group(5)) / 100`. | Formatted to one decimal place via `f'{percentage * 100:.1f}%'` using the incoming sync percentage (not the fraction computed by `xpointer_to_moon()`). |

---

## EPUB Position Mapping Semantics

Position translation between `(chapter, char_offset)` and EPUB document locations is implemented in `epub.py`.

### Spine & Manifest Resolution

`Book.__init__` opens the EPUB ZIP archive and resolves the spine in three steps:

1. Reads `META-INF/container.xml` and extracts the OPF `full-path="..."` attribute.
2. Parses `<item id="..." href="...">` entries in the OPF manifest, normalizing each `href` relative to the OPF directory (`posixpath.normpath(posixpath.join(base, html.unescape(href)))`).
3. Builds the ordered spine (`self.spine`) from `<itemref idref="...">` elements referencing manifest items.

### TOC Resolution (`Book._toc`)

To determine where Moon+ chapters begin, `Book._toc` checks TOC sources in priority order:

1. **NCX (preferred):** Uses the manifest item referenced by `<spine toc="...">`, or falls back to the first `*.ncx` file in the archive. Extracts `<content src="...">` targets.
2. **EPUB 3 Nav (fallback):** Uses the manifest item with `properties="...\bnav\b..."`. When a `<nav ...toc...>...</nav>` block is present, extraction is scoped to that block; otherwise the whole file is searched for `href="..."`.

All extracted targets are resolved relative to the TOC file's directory, HTML-unescaped, stripped of any `#fragment`, and normalized with `posixpath.normpath`.

### Chapter Segmentation (`Book.bounds`)

Moon+ `<chapter>` indices correspond to spine segments derived from the EPUB spine and TOC:

```python
self.bounds = sorted({0} | {self.spine.index(f) for f in toc if f in self.spine})
```

Key properties of this segmentation:

- Segment `0` always begins at spine index `0`, so front matter appearing before the first TOC entry becomes chapter `0`.
- Every spine file referenced by the TOC starts a new chapter segment.
- Spine files *not* referenced by the TOC fold into the preceding chapter segment.

**Worked example (from `test_sync.py`):**

- `spine`: `['OEBPS/front.xhtml', 'OEBPS/c1.xhtml', 'OEBPS/c2a.xhtml', 'OEBPS/c2b.xhtml', 'OEBPS/c3.xhtml']` (indices `0..4`)
- `toc`: `['OEBPS/c1.xhtml', 'OEBPS/c2a.xhtml', 'OEBPS/c3.xhtml']` (indices `1, 2, 4`)
- Resulting `bounds`: `[0, 1, 2, 4]`
  - Chapter `0` starts at `front.xhtml` (index `0`)
  - Chapter `1` starts at `c1.xhtml` (index `1`)
  - Chapter `2` starts at `c2a.xhtml` (index `2`), and `c2b.xhtml` (index `3`) folds into chapter `2`
  - Chapter `3` starts at `c3.xhtml` (index `4`)

### Character Counting (`_Doc` & `text_len`)

Each spine XHTML/HTML document is parsed with Python's `html.parser.HTMLParser(convert_charrefs=True)` so HTML character references (such as `&copy;`) are decoded before counting:

- Only text nodes strictly inside `<body>...</body>` are counted (tags, attributes, and `<head>` content are excluded).
- `text_len(s)` returns `len(s)` directly without whitespace collapsing.
- As the parser walks `<body>`, it records `(self.length, path)` for every element start and stores the first offset for each element path in `offset_of`.
- It handles HTML void elements (`area`, `base`, `br`, `col`, `embed`, `hr`, `img`, `input`, `link`, `meta`, `source`, `track`, `wbr`), self-closing tags (`handle_startendtag`), and unclosed tags (popping back to the matching open ancestor on end tags).

As noted in `epub.py:33`, raw `len(data)` counting is an approximation that aligns with Moon+ Reader percentages within roughly 1% and yields roughly paragraph-level position precision (`test_sync.py:53`).

### Converting `(chapter, char_offset)` to an EPUB Location (`moon_to_xpointer`)

Given `(chapter, offset)` from a `.po` file:

1. Clamp the chapter index: `c = min(max(chapter, 0), len(self.bounds) - 1)` and set the starting spine index `j = self.bounds[c]`.
2. **Cross-file spillover:** While `j + 1 < len(self.files)` and `offset > self.files[j].length`, subtract `self.files[j].length` from `offset` and increment `j`.
   - Offsets legitimately run past a spine file's end both when the TOC skips intermediate spine files (such as `c2a.xhtml` spilling into `c2b.xhtml`) and, in some real EPUBs (for example *Blood Over Bright Haven*, noted in `epub.py:148`), past the next TOC file boundary as well. Because of this, spillover continues across spine files regardless of `bounds`.
3. Clamp `offset = min(offset, self.files[j].length)`.
4. Find the last element starting at or before `offset` using `bisect_right` on `self.files[j].starts`, yielding `/body/DocFragment[{j + 1}]/body...` (with `[1]` steps stripped by `crengine_path()`).

### Converting an EPUB Location to `(chapter, char_offset)` (`xpointer_to_moon`)

Given an EPUB spine index `j` and intra-file character offset `within` (clamped to `self.files[j].length`):

1. Find the chapter segment `c = bisect_right(self.bounds, j) - 1`.
2. Compute the segment-relative character offset:
   $$\text{offset} = \text{abs}(j, \text{within}) - \text{abs}(\text{bounds}[c], 0)$$
   which equals the cumulative text length of spine files from `bounds[c]` through `j - 1`, plus `within`.
3. Compute the overall book fraction:
   $$\text{fraction} = \frac{\text{abs}(j, \text{within})}{\max\left(\sum_k \text{files}[k].\text{length},\ 1\right)}$$
   (`xpointer_to_moon()` returns `(c, offset, fraction)`, though `write_moon()` formats `<percent>` from the incoming sync payload's `percentage` rather than this computed fraction.)

---

## Sync & Conflict Behavior

In `server.py`:

- **Timestamp source:** The `.po` file's filesystem `mtime` (`int(os.stat(path).st_mtime)`) is used as the progress timestamp—not the `<id>` prefix inside the file.
- **Polling & echo prevention (`import_moon_files`):** The background watcher polls every `POLL_SECONDS` (default `10` seconds). A `.po` file is skipped if:
  - its trimmed content does not match `PO_RE`,
  - its content is identical to the last stored `po` string in SQLite (`row['po'] == content`, preventing the server's own write-back from bouncing back as a Moon+ update), or
  - the database already holds a strictly newer timestamp (`row['timestamp'] > mtime`).
- **Conflict resolution:** Newest timestamp wins.
- **Write-back (`write_moon`):** Overwrites the existing `.po` file in place, preserving the existing `<id>` prefix (or `'0'` if unreadable/unmatched), writing `@0` for `<n>`, and storing the written string in the `progress.po` column so the next poll ignores it.

---

## Known Limitations & Implementation Pitfalls

1. **Undocumented upstream format:** `<id>` and `@<n>` are not fully decoded. `<id>` is preserved verbatim (falling back to `'0'`), and `@<n>` is ignored on read and always written as `0`.
2. **No `.po` bootstrapping:** Because Moon+ filenames strip punctuation in a specific `Title - Author.epub.po` form and carry a per-install `<id>` prefix, the server cannot create a `.po` file for a book Moon+ has never opened.
3. **EPUB-only & edition sensitivity:** Non-EPUB files have no `.po` translation, and if Moon+ and the library hold different editions of an EPUB, character offsets and chapter bounds will drift.
4. **Approximate character counting:** Using raw `len(data)` inside `<body>` matches Moon+ percentages within ~1% and resolves to roughly paragraph precision rather than exact character-for-character parity.
5. **Cross-boundary `char_offset` spillover:** Consumers reading `.po` files must allow `char_offset` to spill past both non-TOC spine files and subsequent TOC chapter boundaries.
6. **Caller-supplied `<percent>` on write:** `write_moon()` writes `<percent>` from the incoming sync request (`percentage * 100:.1f`) rather than recalculating it from `xpointer_to_moon()`'s character-count fraction.
