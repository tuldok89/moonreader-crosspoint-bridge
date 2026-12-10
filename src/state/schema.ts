import type { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 1;

export interface DatabaseInitResult {
  wasNewlyCreated: boolean;
}

/**
 * Applies SQLite pragmas and runs versioned schema migrations inside a transaction.
 */
export function initializeDatabase(
  db: DatabaseSync,
  options: { isMemory?: boolean } = {}
): DatabaseInitResult {
  db.exec('PRAGMA foreign_keys = ON;');
  if (!options.isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const currentVersion = Number(versionRow?.user_version ?? 0);

  if (currentVersion === 0) {
    db.exec('BEGIN;');
    try {
      db.exec(`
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

        CREATE INDEX IF NOT EXISTS idx_books_user_po_filename
          ON books (user_id, po_filename COLLATE NOCASE);

        CREATE INDEX IF NOT EXISTS idx_books_user_title_key
          ON books (user_id, title_key);

        CREATE TABLE IF NOT EXISTS po_dirs (
          user_id INTEGER NOT NULL,
          dir_path TEXT NOT NULL COLLATE NOCASE,
          PRIMARY KEY (user_id, dir_path),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        PRAGMA user_version = 1;
      `);
      db.exec('COMMIT;');
      return { wasNewlyCreated: true };
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  return { wasNewlyCreated: false };
}
