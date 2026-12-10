import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { md5Hex } from '../src/crosspoint/client.js';
import type { CrossPointProgressItem } from '../src/crosspoint/types.js';
import { CURRENT_SCHEMA_VERSION } from '../src/state/schema.js';
import { BridgeStore } from '../src/state/store.js';

const cleanups: Array<() => void> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cp-store-'));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function openStore(dataDir: string): BridgeStore {
  const store = new BridgeStore(dataDir);
  cleanups.push(() => store.close());
  return store;
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe('BridgeStore (SQLite + per-user storage)', () => {
  it('initializes schema with user_version = 1 and enforces foreign keys', () => {
    const dataDir = makeTempDir();
    const store = openStore(dataDir);
    store.close();

    const db = new DatabaseSync(path.join(dataDir, 'bridge.db'));
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
      assert.equal(versionRow.user_version, CURRENT_SCHEMA_VERSION);

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      const tableNames = tables.map((t) => t.name);
      assert.ok(tableNames.includes('users'));
      assert.ok(tableNames.includes('books'));
      assert.ok(tableNames.includes('po_dirs'));

      assert.throws(() => {
        db.prepare(
          'INSERT INTO books (user_id, document, po_filename, moon_id, title_key, last_path, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(999, 'doc-1', 'Book.epub.po', '1', 'book', '/Apps/Books/.Moon+/Cache/Book.epub.po', 1);
      }, /FOREIGN KEY constraint failed/);

      assert.throws(() => {
        db.prepare('INSERT INTO po_dirs (user_id, dir_path) VALUES (?, ?)').run(999, '/Custom/Dir');
      }, /FOREIGN KEY constraint failed/);
    } finally {
      db.close();
    }
  });

  it('supports user CRUD, ensureUser idempotency, unique usernames, and cascade deletion', () => {
    const dataDir = makeTempDir();
    const store = openStore(dataDir);

    assert.throws(() => store.createUser({ username: '   ' }), /non-empty/);

    const alice = store.createUser({ username: 'alice', crosspointUsername: 'cp-alice' });
    assert.equal(alice.username, 'alice');
    assert.equal(alice.crosspointUsername, 'cp-alice');
    assert.ok(fs.existsSync(store.resolveUserFilesRoot(alice.id)));

    assert.throws(() => store.createUser({ username: 'alice' }), /UNIQUE constraint failed/);

    const fetchedById = store.getUserById(alice.id);
    assert.deepEqual(fetchedById, alice);

    const fetchedByName = store.getUserByUsername('alice');
    assert.deepEqual(fetchedByName, alice);

    const ensuredSame = store.ensureUser({ username: 'alice' });
    assert.equal(ensuredSame.id, alice.id);
    assert.equal(ensuredSame.crosspointUsername, 'cp-alice');

    const ensuredUpdated = store.ensureUser({ username: 'alice', crosspointUsername: 'cp-alice-2' });
    assert.equal(ensuredUpdated.id, alice.id);
    assert.equal(ensuredUpdated.crosspointUsername, 'cp-alice-2');

    const bob = store.ensureUser({ username: 'bob', crosspointUsername: 'cp-bob' });
    assert.equal(store.listUsers().length, 2);

    store.recordBook(alice.id, {
      document: 'doc-alice',
      poFilename: 'Alice Book.epub.po',
      moonId: '1001',
      titleKey: 'alicebook',
      lastPath: '/Custom/Alice/Alice Book.epub.po',
      updatedAt: 1700000000,
    });
    fs.writeFileSync(store.resolveLocalFilePath(alice.id, '/note.an'), 'alice-note', 'utf8');

    store.recordBook(bob.id, {
      document: 'doc-bob',
      poFilename: 'Bob Book.epub.po',
      moonId: '2001',
      titleKey: 'bobbook',
      lastPath: '/Custom/Bob/Bob Book.epub.po',
      updatedAt: 1700000001,
    });

    assert.equal(store.deleteUser(alice.id, { deleteFiles: true }), true);
    assert.equal(store.deleteUser(alice.id), false);
    assert.equal(store.getUserById(alice.id), undefined);
    assert.equal(store.getBookRecord(alice.id, 'doc-alice'), undefined);
    assert.equal(store.isPoDirectory(alice.id, '/Custom/Alice'), false);
    assert.equal(fs.existsSync(store.resolveUserFilesRoot(alice.id)), false);

    // Bob's data remains untouched
    assert.equal(store.getBookRecord(bob.id, 'doc-bob')?.moonId, '2001');
    assert.equal(store.isPoDirectory(bob.id, '/Custom/Bob'), true);
  });

  it('isolates books, po_dirs, matching, and filenames per user', () => {
    const dataDir = makeTempDir();
    const store = openStore(dataDir);

    const alice = store.createUser({ username: 'alice' });
    const bob = store.createUser({ username: 'bob' });

    const sharedDoc = md5Hex('Dune - Frank Herbert.epub');

    store.recordBook(alice.id, {
      document: sharedDoc,
      poFilename: 'Dune - Frank Herbert.epub.po',
      moonId: '111111',
      titleKey: 'dune',
      lastPath: '/Alice/Sync/Dune - Frank Herbert.epub.po',
      updatedAt: 1700000100,
    });

    store.recordBook(bob.id, {
      document: sharedDoc,
      poFilename: 'Dune (Custom) - Frank Herbert.epub.po',
      moonId: '222222',
      titleKey: 'dunecustom',
      lastPath: '/Bob/Sync/Dune (Custom) - Frank Herbert.epub.po',
      updatedAt: 1700000200,
    });

    assert.equal(store.getMoonId(alice.id, sharedDoc), '111111');
    assert.equal(store.getMoonId(bob.id, sharedDoc), '222222');

    assert.equal(store.isPoDirectory(alice.id, '/Alice/Sync'), true);
    assert.equal(store.isPoDirectory(alice.id, '/Bob/Sync'), false);
    assert.equal(store.isPoDirectory(bob.id, '/Bob/Sync'), true);
    assert.equal(store.isVirtualDirectory(alice.id, '/Bob'), false);
    assert.deepEqual(store.virtualChildDirs(bob.id, '/'), ['Apps', '.Moon+', 'Bob']);

    const cpItems: CrossPointProgressItem[] = [
      {
        document: sharedDoc,
        title: 'Dune',
        author: 'Frank Herbert',
        filename: 'Dune - Frank Herbert.epub',
        percentage: 0.5,
        progress: '/body/DocFragment[1]/body/p[1]',
        device_id: 'cp',
        device: 'CrossPoint',
        timestamp: 1700000300,
      },
      {
        document: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        title: 'The Hobbit',
        author: 'J.R.R. Tolkien',
        filename: 'The Hobbit - J.R.R. Tolkien.epub',
        percentage: 0.25,
        progress: '/body/DocFragment[2]/body/p[1]',
        device_id: 'cp',
        device: 'CrossPoint',
        timestamp: 1700000250,
      },
    ];

    // User-recorded poFilename takes precedence over CrossPoint item filename
    assert.equal(store.poFilenameForItem(alice.id, cpItems[0]), 'Dune - Frank Herbert.epub.po');
    assert.equal(
      store.poFilenameForItem(bob.id, cpItems[0]),
      'Dune (Custom) - Frank Herbert.epub.po'
    );

    // 5-step resolveDocumentForPo scoped per user
    assert.equal(
      store.resolveDocumentForPo(bob.id, 'DUNE (CUSTOM) - Frank Herbert.epub.po', []),
      sharedDoc
    );
    assert.equal(
      store.resolveDocumentForPo(alice.id, 'Dune (Custom) - Frank Herbert.epub.po', []),
      null
    );
    assert.equal(
      store.resolveDocumentForPo(alice.id, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.epub.po', cpItems),
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    );
    assert.equal(
      store.resolveDocumentForPo(alice.id, 'The Hobbit.epub.po', cpItems),
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    );

    // Deleting for Alice does not affect Bob
    assert.equal(store.removeBookByPoFilename(alice.id, 'dune - frank herbert.epub.po'), true);
    assert.equal(store.getBookRecord(alice.id, sharedDoc), undefined);
    assert.equal(store.getBookRecord(bob.id, sharedDoc)?.moonId, '222222');
  });

  it('isolates local file paths per user and rejects traversal or invalid userIds', () => {
    const dataDir = makeTempDir();
    const store = openStore(dataDir);

    const alice = store.createUser({ username: 'alice' });
    const bob = store.createUser({ username: 'bob' });

    const aliceFile = store.resolveLocalFilePath(alice.id, '/Apps/Books/note.an');
    const bobFile = store.resolveLocalFilePath(bob.id, '/Apps/Books/note.an');

    assert.equal(
      aliceFile,
      path.join(dataDir, 'files', String(alice.id), 'Apps', 'Books', 'note.an')
    );
    assert.equal(
      bobFile,
      path.join(dataDir, 'files', String(bob.id), 'Apps', 'Books', 'note.an')
    );
    assert.notEqual(aliceFile, bobFile);

    assert.throws(() => store.resolveLocalFilePath(0, '/note.an'), /Invalid userId/);
    assert.throws(() => store.resolveLocalFilePath(-1, '/note.an'), /Invalid userId/);
    assert.throws(() => store.resolveLocalFilePath(1.5, '/note.an'), /Invalid userId/);
    assert.throws(() => store.resolveLocalFilePath(alice.id, '/../2/note.an'), /Invalid WebDAV path/);
    assert.throws(() => store.resolveLocalFilePath(alice.id, '../../2/note.an'), /Invalid WebDAV path/);
  });

  it('persists users, books, and po_dirs across close and reopen', () => {
    const dataDir = makeTempDir();
    const store1 = new BridgeStore(dataDir);
    const user = store1.ensureUser({ username: 'reader', crosspointUsername: 'cp-reader' });
    store1.recordBook(user.id, {
      document: 'doc-persist',
      poFilename: 'Persisted - Author.epub.po',
      moonId: '777',
      titleKey: 'persisted',
      lastPath: '/PersistedDir/Persisted - Author.epub.po',
      updatedAt: 1700001000,
    });
    store1.recordPoDir(user.id, '/Extra/Cache');
    store1.close();

    const store2 = openStore(dataDir);
    const reopenedUser = store2.getUserByUsername('reader');
    assert.ok(reopenedUser);
    assert.equal(reopenedUser.id, user.id);
    assert.deepEqual(store2.getBookRecord(reopenedUser.id, 'doc-persist'), {
      userId: reopenedUser.id,
      document: 'doc-persist',
      poFilename: 'Persisted - Author.epub.po',
      moonId: '777',
      titleKey: 'persisted',
      lastPath: '/PersistedDir/Persisted - Author.epub.po',
      updatedAt: 1700001000,
    });
    assert.equal(store2.isPoDirectory(reopenedUser.id, '/PersistedDir'), true);
    assert.equal(store2.isPoDirectory(reopenedUser.id, '/Extra/Cache'), true);
  });

  it('migrates legacy bridge-state.json and flat files/ directory once on startup', () => {
    const dataDir = makeTempDir();
    const legacyFilesDir = path.join(dataDir, 'files', 'Apps', 'Books', '.Moon+', 'Cache');
    fs.mkdirSync(legacyFilesDir, { recursive: true });
    fs.writeFileSync(path.join(legacyFilesDir, 'Foundryside.epub.an'), 'annotation-payload', 'utf8');

    const legacyJsonPath = path.join(dataDir, 'bridge-state.json');
    fs.writeFileSync(
      legacyJsonPath,
      JSON.stringify({
        books: {
          doc123: {
            document: 'doc123',
            poFilename: 'Foundryside - Robert Jackson Bennett.epub.po',
            moonId: '1754242360708',
            titleKey: 'foundryside',
            lastPath: '/Apps/Books/.Moon+/Cache/Foundryside - Robert Jackson Bennett.epub.po',
            updatedAt: 1796735702,
          },
        },
        poDirs: ['/Custom/LegacyDir'],
      }),
      'utf8'
    );

    const store1 = new BridgeStore(dataDir);
    const defaultUser = store1.ensureUser({ username: 'reader', crosspointUsername: 'cp-reader' });
    const result1 = store1.migrateLegacyState(defaultUser.id);

    assert.equal(result1.migratedBooks, 1);
    assert.equal(result1.migratedPoDirs, 2);
    assert.equal(result1.migratedFiles, true);

    assert.equal(fs.existsSync(legacyJsonPath), false);
    assert.equal(fs.existsSync(`${legacyJsonPath}.migrated`), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'files', 'Apps')), false);
    assert.equal(
      fs.readFileSync(
        store1.resolveLocalFilePath(
          defaultUser.id,
          '/Apps/Books/.Moon+/Cache/Foundryside.epub.an'
        ),
        'utf8'
      ),
      'annotation-payload'
    );
    assert.equal(store1.getBookRecord(defaultUser.id, 'doc123')?.moonId, '1754242360708');
    assert.equal(store1.isPoDirectory(defaultUser.id, '/Custom/LegacyDir'), true);

    store1.close();

    // Reopening and running migrateLegacyState again should be a no-op and preserve other users' files
    const store2 = openStore(dataDir);
    const secondUser = store2.createUser({ username: 'second' });
    fs.writeFileSync(store2.resolveLocalFilePath(secondUser.id, '/second.an'), 'keep-me', 'utf8');

    const result2 = store2.migrateLegacyState(defaultUser.id);
    assert.deepEqual(result2, {
      migratedBooks: 0,
      migratedPoDirs: 0,
      migratedFiles: false,
    });
    assert.equal(
      fs.readFileSync(store2.resolveLocalFilePath(secondUser.id, '/second.an'), 'utf8'),
      'keep-me'
    );
  });
});
