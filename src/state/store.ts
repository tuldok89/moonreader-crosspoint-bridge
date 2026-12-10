import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { md5Hex } from '../crosspoint/client.js';
import type { CrossPointProgressItem } from '../crosspoint/types.js';
import { isPoPath, parsePoFilename, sanitizeMoonSegment, titleKey } from '../moonreader/po.js';
import { initializeDatabase } from './schema.js';

export interface UserRecord {
  id: number;
  username: string;
  crosspointUsername: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BookRecord {
  userId: number;
  document: string;
  poFilename: string;
  moonId: string;
  titleKey: string;
  lastPath: string;
  updatedAt: number;
}

export type BookRecordInput = Omit<BookRecord, 'userId'>;

export interface BridgeStoreOptions {
  dbPath?: string;
}

export interface LegacyMigrationResult {
  migratedBooks: number;
  migratedPoDirs: number;
  migratedFiles: boolean;
}

interface LegacyPersistedState {
  books?: Record<string, Partial<Omit<BookRecord, 'userId'>>>;
  poDirs?: string[];
}

interface UserRow {
  id: number;
  username: string;
  crosspoint_username: string | null;
  created_at: number;
  updated_at: number;
}

interface BookRow {
  user_id: number;
  document: string;
  po_filename: string;
  moon_id: string;
  title_key: string;
  last_path: string;
  updated_at: number;
}

interface PoDirRow {
  dir_path: string;
}

const DEFAULT_PO_DIRS = ['/Apps/Books/.Moon+/Cache', '/.Moon+/Cache'];

function mapUserRow(row: UserRow): UserRecord {
  return {
    id: Number(row.id),
    username: String(row.username),
    crosspointUsername: row.crosspoint_username === null ? null : String(row.crosspoint_username),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapBookRow(row: BookRow): BookRecord {
  return {
    userId: Number(row.user_id),
    document: String(row.document),
    poFilename: String(row.po_filename),
    moonId: String(row.moon_id),
    titleKey: String(row.title_key),
    lastPath: String(row.last_path),
    updatedAt: Number(row.updated_at),
  };
}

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
  readonly dbPath: string;

  private readonly db: DatabaseSync;
  private readonly wasNewlyCreated: boolean;
  private legacyFilesMigrated = false;
  private closed = false;

  private readonly stmtInsertUser: StatementSync;
  private readonly stmtGetUserById: StatementSync;
  private readonly stmtGetUserByUsername: StatementSync;
  private readonly stmtUpdateUserCrossPoint: StatementSync;
  private readonly stmtListUsers: StatementSync;
  private readonly stmtDeleteUser: StatementSync;

  private readonly stmtListPoDirs: StatementSync;
  private readonly stmtHasPoDir: StatementSync;
  private readonly stmtInsertPoDir: StatementSync;

  private readonly stmtGetBook: StatementSync;
  private readonly stmtListBooks: StatementSync;
  private readonly stmtUpsertBook: StatementSync;
  private readonly stmtInsertBookIgnore: StatementSync;
  private readonly stmtDeleteBookByPoFilename: StatementSync;
  private readonly stmtFindDocByPoFilename: StatementSync;
  private readonly stmtFindDocByTitleKey: StatementSync;

  constructor(dataDir: string, options: BridgeStoreOptions = {}) {
    this.dataDir = path.resolve(dataDir);
    this.filesRoot = path.join(this.dataDir, 'files');
    const isMemory = options.dbPath === ':memory:';
    this.dbPath = isMemory ? ':memory:' : path.resolve(options.dbPath ?? path.join(this.dataDir, 'bridge.db'));

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.filesRoot, { recursive: true });
    if (!isMemory) {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });

    const init = initializeDatabase(this.db, { isMemory });
    this.wasNewlyCreated = init.wasNewlyCreated;

    this.stmtInsertUser = this.db.prepare(
      'INSERT INTO users (username, crosspoint_username, created_at, updated_at) VALUES (?, ?, ?, ?)'
    );
    this.stmtGetUserById = this.db.prepare(
      'SELECT id, username, crosspoint_username, created_at, updated_at FROM users WHERE id = ?'
    );
    this.stmtGetUserByUsername = this.db.prepare(
      'SELECT id, username, crosspoint_username, created_at, updated_at FROM users WHERE username = ?'
    );
    this.stmtUpdateUserCrossPoint = this.db.prepare(
      'UPDATE users SET crosspoint_username = ?, updated_at = ? WHERE id = ?'
    );
    this.stmtListUsers = this.db.prepare(
      'SELECT id, username, crosspoint_username, created_at, updated_at FROM users ORDER BY id ASC'
    );
    this.stmtDeleteUser = this.db.prepare('DELETE FROM users WHERE id = ?');

    this.stmtListPoDirs = this.db.prepare(
      'SELECT dir_path FROM po_dirs WHERE user_id = ? ORDER BY dir_path ASC'
    );
    this.stmtHasPoDir = this.db.prepare(
      'SELECT 1 FROM po_dirs WHERE user_id = ? AND dir_path = ?'
    );
    this.stmtInsertPoDir = this.db.prepare(
      'INSERT OR IGNORE INTO po_dirs (user_id, dir_path) VALUES (?, ?)'
    );

    this.stmtGetBook = this.db.prepare(
      'SELECT user_id, document, po_filename, moon_id, title_key, last_path, updated_at FROM books WHERE user_id = ? AND document = ?'
    );
    this.stmtListBooks = this.db.prepare(
      'SELECT user_id, document, po_filename, moon_id, title_key, last_path, updated_at FROM books WHERE user_id = ? ORDER BY updated_at DESC, document ASC'
    );
    this.stmtUpsertBook = this.db.prepare(`
      INSERT INTO books (user_id, document, po_filename, moon_id, title_key, last_path, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, document) DO UPDATE SET
        po_filename = excluded.po_filename,
        moon_id = excluded.moon_id,
        title_key = excluded.title_key,
        last_path = excluded.last_path,
        updated_at = excluded.updated_at
    `);
    this.stmtInsertBookIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO books (user_id, document, po_filename, moon_id, title_key, last_path, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtDeleteBookByPoFilename = this.db.prepare(
      'DELETE FROM books WHERE user_id = ? AND po_filename = ?'
    );
    this.stmtFindDocByPoFilename = this.db.prepare(
      'SELECT document FROM books WHERE user_id = ? AND po_filename = ? LIMIT 1'
    );
    this.stmtFindDocByTitleKey = this.db.prepare(
      'SELECT document FROM books WHERE user_id = ? AND title_key = ? LIMIT 1'
    );
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  private getUserPoDirs(userId: number): string[] {
    const rows = this.stmtListPoDirs.all(userId) as unknown as PoDirRow[];
    return rows.map((row) => String(row.dir_path));
  }

  createUser(input: { username: string; crosspointUsername?: string | null }): UserRecord {
    const username = input.username.trim();
    if (!username) {
      throw new Error('Username must be a non-empty string');
    }
    const crosspointUsername =
      input.crosspointUsername === undefined ? null : input.crosspointUsername;
    const now = Math.floor(Date.now() / 1000);
    const result = this.stmtInsertUser.run(username, crosspointUsername, now, now);
    const userId = Number(result.lastInsertRowid);
    fs.mkdirSync(this.resolveUserFilesRoot(userId), { recursive: true });
    return this.getUserById(userId)!;
  }

  getUserById(userId: number): UserRecord | undefined {
    const row = this.stmtGetUserById.get(userId) as UserRow | undefined;
    return row ? mapUserRow(row) : undefined;
  }

  getUserByUsername(username: string): UserRecord | undefined {
    const row = this.stmtGetUserByUsername.get(username) as UserRow | undefined;
    return row ? mapUserRow(row) : undefined;
  }

  ensureUser(input: { username: string; crosspointUsername?: string | null }): UserRecord {
    const username = input.username.trim();
    if (!username) {
      throw new Error('Username must be a non-empty string');
    }
    const existing = this.getUserByUsername(username);
    if (existing) {
      fs.mkdirSync(this.resolveUserFilesRoot(existing.id), { recursive: true });
      if (
        input.crosspointUsername !== undefined &&
        existing.crosspointUsername !== input.crosspointUsername
      ) {
        const now = Math.floor(Date.now() / 1000);
        this.stmtUpdateUserCrossPoint.run(input.crosspointUsername, now, existing.id);
        return this.getUserById(existing.id)!;
      }
      return existing;
    }
    return this.createUser({
      username,
      crosspointUsername: input.crosspointUsername,
    });
  }

  listUsers(): UserRecord[] {
    const rows = this.stmtListUsers.all() as unknown as UserRow[];
    return rows.map(mapUserRow);
  }

  deleteUser(userId: number, options: { deleteFiles?: boolean } = {}): boolean {
    const result = this.stmtDeleteUser.run(userId);
    const deleted = Number(result.changes) > 0;
    if (deleted && options.deleteFiles) {
      fs.rmSync(this.resolveUserFilesRoot(userId), { recursive: true, force: true });
    }
    return deleted;
  }

  resolveUserFilesRoot(userId: number): string {
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new Error(`Invalid userId: ${userId}`);
    }
    return path.resolve(this.filesRoot, String(userId));
  }

  /**
   * Resolves a WebDAV path safely under `DATA_DIR/files/<user_id>`.
   * Rejects any path traversal attempt outside the user's file root.
   */
  resolveLocalFilePath(userId: number, webdavPath: string): string {
    const userRoot = this.resolveUserFilesRoot(userId);
    const rawSegments = webdavPath.replace(/\\/g, '/').split('/').filter(Boolean);
    if (rawSegments.some((s) => s === '..')) {
      throw new Error(`Invalid WebDAV path: ${webdavPath}`);
    }
    const normalized = normalizeWebDavPath(webdavPath);
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some((s) => s === '..' || s === '.')) {
      throw new Error(`Invalid WebDAV path: ${webdavPath}`);
    }
    const target = path.resolve(userRoot, ...segments);
    const rootWithSep = userRoot.endsWith(path.sep) ? userRoot : userRoot + path.sep;
    if (target !== userRoot && !target.startsWith(rootWithSep)) {
      throw new Error(`Path escapes DATA_DIR/files/${userId}: ${webdavPath}`);
    }
    return target;
  }

  isPoDirectory(userId: number, webdavDirPath: string): boolean {
    const normalized = normalizeWebDavPath(webdavDirPath);
    const lower = normalized.toLowerCase();
    if (DEFAULT_PO_DIRS.some((dir) => lower === dir.toLowerCase())) {
      return true;
    }
    return this.stmtHasPoDir.get(userId, normalized) !== undefined;
  }

  isVirtualDirectory(userId: number, webdavDirPath: string): boolean {
    const normalized = normalizeWebDavPath(webdavDirPath);
    if (normalized === '/') return true;
    const lower = normalized.toLowerCase();
    const userDirs = this.getUserPoDirs(userId);
    for (const dir of [...DEFAULT_PO_DIRS, ...userDirs]) {
      const dirLower = dir.toLowerCase();
      if (dirLower === lower || dirLower.startsWith(`${lower}/`)) {
        return true;
      }
    }
    return false;
  }

  virtualChildDirs(userId: number, webdavDirPath: string): string[] {
    const normalized = normalizeWebDavPath(webdavDirPath);
    const prefix = normalized === '/' ? '/' : `${normalized}/`;
    const children = new Set<string>();
    const userDirs = this.getUserPoDirs(userId);

    for (const dir of [...DEFAULT_PO_DIRS, ...userDirs]) {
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

  recordPoDir(userId: number, webdavDirPath: string): void {
    const normalized = normalizeWebDavPath(webdavDirPath);
    this.stmtInsertPoDir.run(userId, normalized);
  }

  getMoonId(userId: number, document: string): string | undefined {
    return this.getBookRecord(userId, document)?.moonId;
  }

  getBookRecord(userId: number, document: string): BookRecord | undefined {
    const row = this.stmtGetBook.get(userId, document) as BookRow | undefined;
    return row ? mapBookRow(row) : undefined;
  }

  listBooks(userId: number): BookRecord[] {
    const rows = this.stmtListBooks.all(userId) as unknown as BookRow[];
    return rows.map(mapBookRow);
  }

  recordBook(userId: number, record: BookRecordInput): void {
    const normalizedLastPath = normalizeWebDavPath(record.lastPath);
    const parent = normalizeWebDavPath(path.posix.dirname(normalizedLastPath));
    this.runInTransaction(() => {
      this.stmtUpsertBook.run(
        userId,
        record.document,
        record.poFilename,
        record.moonId,
        record.titleKey,
        normalizedLastPath,
        record.updatedAt
      );
      this.stmtInsertPoDir.run(userId, parent);
    });
  }

  removeBookByPoFilename(userId: number, poBasename: string): boolean {
    const result = this.stmtDeleteBookByPoFilename.run(userId, poBasename);
    return Number(result.changes) > 0;
  }

  poFilenameForItem(userId: number, item: CrossPointProgressItem): string {
    const recorded = this.getBookRecord(userId, item.document)?.poFilename;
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

  resolveDocumentForPo(
    userId: number,
    poBasename: string,
    items: CrossPointProgressItem[]
  ): string | null {
    const lowerBase = poBasename.toLowerCase();
    const parsedPo = parsePoFilename(poBasename);

    // 1. Exact previously recorded Moon+ filename
    const exactRecorded = this.stmtFindDocByPoFilename.get(userId, poBasename) as
      | { document: string }
      | undefined;
    if (exactRecorded) {
      return String(exactRecorded.document);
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
      const localTitleMatch = this.stmtFindDocByTitleKey.get(userId, parsedPo.titleKey) as
        | { document: string }
        | undefined;
      if (localTitleMatch) {
        return String(localTitleMatch.document);
      }
    }

    return null;
  }

  fallbackDocumentId(poBasename: string): string {
    return md5Hex(parsePoFilename(poBasename).bookFilename);
  }

  migrateLegacyState(userId: number, legacyJsonPath?: string): LegacyMigrationResult {
    const userFilesRoot = this.resolveUserFilesRoot(userId);
    let migratedFiles = false;

    if (this.wasNewlyCreated && !this.legacyFilesMigrated) {
      this.legacyFilesMigrated = true;
      const userDirName = String(userId);
      const entries = fs.readdirSync(this.filesRoot);
      const legacyEntries = entries.filter((entry) => entry !== userDirName);
      if (legacyEntries.length > 0) {
        fs.mkdirSync(userFilesRoot, { recursive: true });
        for (const entry of legacyEntries) {
          const srcPath = path.join(this.filesRoot, entry);
          const destPath = path.join(userFilesRoot, entry);
          if (!fs.existsSync(destPath)) {
            fs.renameSync(srcPath, destPath);
            migratedFiles = true;
          }
        }
      }
    }

    const jsonPath = path.resolve(legacyJsonPath ?? path.join(this.dataDir, 'bridge-state.json'));
    let migratedBooks = 0;
    let migratedPoDirs = 0;

    if (fs.existsSync(jsonPath)) {
      const raw = fs.readFileSync(jsonPath, 'utf8');
      const parsed = JSON.parse(raw) as LegacyPersistedState;

      this.runInTransaction(() => {
        if (Array.isArray(parsed.poDirs)) {
          for (const dir of parsed.poDirs) {
            if (typeof dir === 'string' && dir.trim() !== '') {
              const res = this.stmtInsertPoDir.run(userId, normalizeWebDavPath(dir));
              migratedPoDirs += Number(res.changes);
            }
          }
        }

        if (parsed.books && typeof parsed.books === 'object') {
          for (const [docKey, rec] of Object.entries(parsed.books)) {
            if (!rec || typeof rec !== 'object') continue;
            const document = typeof rec.document === 'string' && rec.document ? rec.document : docKey;
            const poFilename = typeof rec.poFilename === 'string' ? rec.poFilename : '';
            if (!document || !poFilename) continue;

            const moonId = typeof rec.moonId === 'string' ? rec.moonId : '0';
            const recTitleKey =
              typeof rec.titleKey === 'string' ? rec.titleKey : parsePoFilename(poFilename).titleKey;
            const lastPath = normalizeWebDavPath(
              typeof rec.lastPath === 'string' && rec.lastPath
                ? rec.lastPath
                : `/Apps/Books/.Moon+/Cache/${poFilename}`
            );
            const updatedAt = typeof rec.updatedAt === 'number' ? rec.updatedAt : 0;

            const bookRes = this.stmtInsertBookIgnore.run(
              userId,
              document,
              poFilename,
              moonId,
              recTitleKey,
              lastPath,
              updatedAt
            );
            migratedBooks += Number(bookRes.changes);

            const parentDir = normalizeWebDavPath(path.posix.dirname(lastPath));
            const dirRes = this.stmtInsertPoDir.run(userId, parentDir);
            migratedPoDirs += Number(dirRes.changes);
          }
        }
      });

      const baseMigratedPath = `${jsonPath}.migrated`;
      const migratedPath = fs.existsSync(baseMigratedPath)
        ? `${baseMigratedPath}.${Date.now()}`
        : baseMigratedPath;
      fs.renameSync(jsonPath, migratedPath);
    }

    return { migratedBooks, migratedPoDirs, migratedFiles };
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
