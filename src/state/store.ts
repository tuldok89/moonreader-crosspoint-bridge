import fs from 'node:fs';
import path from 'node:path';
import { md5Hex } from '../crosspoint/client.js';
import type { CrossPointProgressItem } from '../crosspoint/types.js';
import { isPoPath, parsePoFilename, sanitizeMoonSegment, titleKey } from '../moonreader/po.js';

export interface BookRecord {
  document: string;
  poFilename: string;
  moonId: string;
  titleKey: string;
  lastPath: string;
  updatedAt: number;
}

interface PersistedState {
  books: Record<string, BookRecord>;
  poDirs: string[];
}

const DEFAULT_PO_DIRS = ['/Apps/Books/.Moon+/Cache', '/.Moon+/Cache'];

export function normalizeWebDavPath(rawPath: string): string {
  const posix = path.posix.normalize(rawPath.replace(/\\/g, '/'));
  const withLeading = posix.startsWith('/') ? posix : `/${posix}`;
  if (withLeading.length > 1 && withLeading.endsWith('/')) {
    return withLeading.slice(0, -1);
  }
  return withLeading;
}

export class BridgeStore {
  readonly dataDir: string;
  readonly filesRoot: string;
  readonly statePath: string;
  private state: PersistedState;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.filesRoot = path.join(this.dataDir, 'files');
    this.statePath = path.join(this.dataDir, 'bridge-state.json');

    fs.mkdirSync(this.filesRoot, { recursive: true });
    this.state = this.loadState();
  }

  private loadState(): PersistedState {
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      return {
        books: parsed.books && typeof parsed.books === 'object' ? parsed.books : {},
        poDirs: Array.isArray(parsed.poDirs) ? parsed.poDirs.map(normalizeWebDavPath) : [],
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { books: {}, poDirs: [] };
      }
      throw err;
    }
  }

  private saveState(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.statePath);
  }

  /**
   * Resolves a WebDAV path safely under `DATA_DIR/files`.
   * Rejects any path traversal attempt outside `filesRoot`.
   */
  resolveLocalFilePath(webdavPath: string): string {
    const normalized = normalizeWebDavPath(webdavPath);
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some((s) => s === '..' || s === '.')) {
      throw new Error(`Invalid WebDAV path: ${webdavPath}`);
    }
    const target = path.resolve(this.filesRoot, ...segments);
    const rootWithSep = this.filesRoot.endsWith(path.sep)
      ? this.filesRoot
      : this.filesRoot + path.sep;
    if (target !== this.filesRoot && !target.startsWith(rootWithSep)) {
      throw new Error(`Path escapes DATA_DIR/files: ${webdavPath}`);
    }
    return target;
  }

  isPoDirectory(webdavDirPath: string): boolean {
    const normalized = normalizeWebDavPath(webdavDirPath);
    const lower = normalized.toLowerCase();
    if (DEFAULT_PO_DIRS.some((dir) => lower === dir.toLowerCase())) {
      return true;
    }
    return this.state.poDirs.some((dir) => dir.toLowerCase() === lower);
  }

  isVirtualDirectory(webdavDirPath: string): boolean {
    const normalized = normalizeWebDavPath(webdavDirPath);
    if (normalized === '/') return true;
    const lower = normalized.toLowerCase();
    for (const dir of [...DEFAULT_PO_DIRS, ...this.state.poDirs]) {
      const dirLower = dir.toLowerCase();
      if (dirLower === lower || dirLower.startsWith(`${lower}/`)) {
        return true;
      }
    }
    return false;
  }

  virtualChildDirs(webdavDirPath: string): string[] {
    const normalized = normalizeWebDavPath(webdavDirPath);
    const prefix = normalized === '/' ? '/' : `${normalized}/`;
    const children = new Set<string>();

    for (const dir of [...DEFAULT_PO_DIRS, ...this.state.poDirs]) {
      if (dir.toLowerCase().startsWith(prefix.toLowerCase()) && dir.length > prefix.length) {
        const rest = dir.slice(prefix.length);
        const firstSegment = rest.split('/')[0];
        if (firstSegment) {
          children.add(firstSegment);
        }
      }
    }
    return [...children];
  }

  recordPoDir(webdavDirPath: string): void {
    const normalized = normalizeWebDavPath(webdavDirPath);
    if (!this.state.poDirs.some((d) => d.toLowerCase() === normalized.toLowerCase())) {
      this.state.poDirs.push(normalized);
      this.saveState();
    }
  }

  getMoonId(document: string): string | undefined {
    return this.state.books[document]?.moonId;
  }

  getBookRecord(document: string): BookRecord | undefined {
    return this.state.books[document];
  }

  recordBook(record: BookRecord): void {
    this.state.books[record.document] = record;
    const parent = normalizeWebDavPath(path.posix.dirname(record.lastPath));
    if (!this.state.poDirs.some((d) => d.toLowerCase() === parent.toLowerCase())) {
      this.state.poDirs.push(parent);
    }
    this.saveState();
  }

  removeBookByPoFilename(poBasename: string): boolean {
    const lower = poBasename.toLowerCase();
    let changed = false;
    for (const [doc, rec] of Object.entries(this.state.books)) {
      if (rec.poFilename.toLowerCase() === lower) {
        delete this.state.books[doc];
        changed = true;
      }
    }
    if (changed) {
      this.saveState();
    }
    return changed;
  }

  poFilenameForItem(item: CrossPointProgressItem): string {
    const recorded = this.state.books[item.document]?.poFilename;
    if (recorded) return recorded;

    if (item.filename && item.filename.trim() !== '') {
      const base = path.posix.basename(item.filename.trim());
      return isPoPath(base) ? base : `${base}.po`;
    }

    if (item.title && item.title.trim() !== '') {
      const cleanTitle = sanitizeMoonSegment(item.title);
      const cleanAuthor = item.author ? sanitizeMoonSegment(item.author) : '';
      if (cleanTitle) {
        return cleanAuthor ? `${cleanTitle} - ${cleanAuthor}.epub.po` : `${cleanTitle}.epub.po`;
      }
    }

    return `${item.document}.epub.po`;
  }

  resolveDocumentForPo(poBasename: string, items: CrossPointProgressItem[]): string | null {
    const lowerBase = poBasename.toLowerCase();
    const parsedPo = parsePoFilename(poBasename);

    // 1. Exact previously recorded Moon+ filename
    for (const rec of Object.values(this.state.books)) {
      if (rec.poFilename.toLowerCase() === lowerBase) {
        return rec.document;
      }
    }

    // 2. Exact filename match from CrossPoint metadata
    for (const item of items) {
      if (!item.filename) continue;
      const itemBase = path.posix.basename(item.filename.trim());
      const expectedPo = isPoPath(itemBase) ? itemBase : `${itemBase}.po`;
      if (expectedPo.toLowerCase() === lowerBase) {
        return item.document;
      }
    }

    // 3. Fallback synthetic filename (`<document>.epub.po`)
    for (const item of items) {
      if (lowerBase.startsWith(`${item.document.toLowerCase()}.`)) {
        return item.document;
      }
    }

    // 4. Normalized titleKey match against CrossPoint items
    if (parsedPo.titleKey) {
      for (const item of items) {
        if (item.title && titleKey(item.title) === parsedPo.titleKey) {
          return item.document;
        }
        if (item.filename) {
          const itemParsed = parsePoFilename(
            isPoPath(item.filename) ? item.filename : `${path.posix.basename(item.filename)}.po`
          );
          if (itemParsed.titleKey === parsedPo.titleKey) {
            return item.document;
          }
        }
      }
    }

    // 5. Normalized titleKey match against local state
    if (parsedPo.titleKey) {
      for (const rec of Object.values(this.state.books)) {
        if (rec.titleKey === parsedPo.titleKey) {
          return rec.document;
        }
      }
    }

    return null;
  }

  fallbackDocumentId(poBasename: string): string {
    return md5Hex(parsePoFilename(poBasename).bookFilename);
  }
}
