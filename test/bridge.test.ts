import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { Config } from '../src/config.js';
import { CrossPointApiError, CrossPointClient, md5Hex } from '../src/crosspoint/client.js';
import type { CrossPointProgressItem } from '../src/crosspoint/types.js';
import { BridgeStore } from '../src/state/store.js';
import { BridgeFileSystem } from '../src/webdav/filesystem.js';
import { createBridgeWebDAVServer, type BridgeServerHandle } from '../src/webdav/server.js';

interface RecordedPut {
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

class MockCrossPointServer {
  private readonly server: http.Server;
  private readonly expectedUser: string;
  private readonly expectedKey: string;
  readonly items = new Map<string, CrossPointProgressItem>();
  readonly puts: RecordedPut[] = [];
  readonly requests: string[] = [];
  pageSize = 1;
  failNextRequest: { status: number; body: string; pathPrefix?: string } | null = null;

  constructor(username: string, password: string) {
    this.expectedUser = username;
    this.expectedKey = md5Hex(password);
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    this.requests.push(`${req.method} ${url.pathname}${url.search}`);

    if (
      req.headers['x-auth-user'] !== this.expectedUser ||
      req.headers['x-auth-key'] !== this.expectedKey
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 2001, message: 'Unauthorized' }));
      return;
    }

    if (
      this.failNextRequest &&
      (!this.failNextRequest.pathPrefix || url.pathname.startsWith(this.failNextRequest.pathPrefix))
    ) {
      const failure = this.failNextRequest;
      this.failNextRequest = null;
      res.writeHead(failure.status, { 'Content-Type': 'application/json' });
      res.end(failure.body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/users/auth') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ authorized: 'OK' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/progress') {
      const all = [...this.items.values()].sort((a, b) => b.timestamp - a.timestamp);
      const cursorParam = url.searchParams.get('cursor');
      const offset = cursorParam ? Number.parseInt(cursorParam, 10) : 0;
      const slice = all.slice(offset, offset + this.pageSize);
      const next = offset + this.pageSize < all.length ? String(offset + this.pageSize) : null;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: slice, next }));
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/syncs/progress/')) {
      const doc = decodeURIComponent(url.pathname.slice('/syncs/progress/'.length));
      const item = this.items.get(doc);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!item) {
        res.end('{}');
        return;
      }
      res.end(
        JSON.stringify({
          document: item.document,
          progress: item.progress,
          percentage: item.percentage,
          device: item.device,
          device_id: item.device_id,
          timestamp: item.timestamp,
        })
      );
      return;
    }

    if (req.method === 'PUT' && url.pathname === '/syncs/progress') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      this.puts.push({ headers: req.headers, body });

      const document = String(body.document);
      const meta = (body.metadata as Record<string, string> | undefined) ?? {};
      const existing = this.items.get(document);
      const timestamp = 1785000000;

      this.items.set(document, {
        document,
        title: meta.title ?? existing?.title ?? null,
        author: meta.authors ?? existing?.author ?? null,
        filename: meta.filename ?? existing?.filename ?? null,
        percentage: Number(body.percentage),
        progress: String(body.progress),
        device: String(body.device ?? ''),
        device_id: String(body.device_id ?? ''),
        timestamp,
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ document, timestamp }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected mock server address');
    }
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function basicAuth(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

async function webdavRequest(
  baseUrl: string,
  method: string,
  davPath: string,
  options: { auth?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: Headers; body: string }> {
  const res = await fetch(`${baseUrl}${davPath}`, {
    method,
    headers: {
      ...(options.auth ? { Authorization: options.auth } : {}),
      ...options.headers,
    },
    body: options.body,
  });
  return {
    status: res.status,
    headers: res.headers,
    body: await res.text(),
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface SetupHarnessOptions {
  nodeEnv?: string;
  onError?: (message: string, error?: unknown) => void;
}

async function setupHarness(options: SetupHarnessOptions = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cp-bridge-'));
  const mockCp = new MockCrossPointServer('cp-user', 'cp-pass');
  const cpUrl = await mockCp.start();

  mockCp.items.set('25f8abb4f4f5594f02f361726814fea1', {
    document: '25f8abb4f4f5594f02f361726814fea1',
    title: 'Foundryside',
    author: 'Robert Jackson Bennett',
    filename: 'Foundryside - Robert Jackson Bennett.epub',
    percentage: 0.2853,
    progress: '/body/DocFragment[16]/body/div[1]/p[143]',
    device_id: 'crosspoint-reader',
    device: 'CrossPoint',
    timestamp: 1783913361,
  });
  mockCp.items.set('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
    document: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'Dune',
    author: 'Frank Herbert',
    filename: null,
    percentage: 0.5,
    progress: '/body/DocFragment[4]/body/p[1]',
    device_id: 'crosspoint-reader',
    device: 'CrossPoint',
    timestamp: 1783910000,
  });

  const config: Config = {
    webdavUsername: 'dav-user',
    webdavPassword: 'dav-pass',
    crosspointUsername: 'cp-user',
    crosspointPassword: 'cp-pass',
    crosspointUrl: cpUrl,
    crosspointDevice: 'MoonReader+',
    crosspointDeviceId: 'moonreader-crosspoint-bridge',
    port: 0,
    host: '127.0.0.1',
    dataDir,
    progressCacheTtlMs: 5000,
    nodeEnv: options.nodeEnv ?? 'test',
  };

  const fsErrorLogger = options.nodeEnv === 'development' ? options.onError : undefined;
  const store = new BridgeStore(dataDir);
  const defaultUser = store.ensureUser({
    username: config.webdavUsername,
    crosspointUsername: config.crosspointUsername,
  });
  const crosspoint = CrossPointClient.fromConfig(config);
  const fileSystem = new BridgeFileSystem(store, crosspoint, {
    defaultUserId: defaultUser.id,
    onError: fsErrorLogger,
  });
  const webdavHandle: BridgeServerHandle = createBridgeWebDAVServer({
    config,
    fileSystem,
    onError: options.onError,
  });
  const { port } = await webdavHandle.start();
  const davUrl = `http://127.0.0.1:${port}`;

  cleanups.push(async () => {
    await webdavHandle.stop();
    store.close();
    await mockCp.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return {
    dataDir,
    defaultUserId: defaultUser.id,
    mockCp,
    davUrl,
    auth: basicAuth('dav-user', 'dav-pass'),
  };
}

describe('MoonReader <-> CrossPoint WebDAV bridge', () => {
  it('enforces WebDAV Basic Auth', async () => {
    const { davUrl } = await setupHarness();

    const noAuth = await webdavRequest(davUrl, 'PROPFIND', '/Apps/Books/.Moon+/Cache', {
      headers: { Depth: '1' },
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await webdavRequest(davUrl, 'PROPFIND', '/Apps/Books/.Moon+/Cache', {
      auth: basicAuth('dav-user', 'wrong-password'),
      headers: { Depth: '1' },
    });
    assert.equal(badAuth.status, 401);
  });

  it('maps PROPFIND to paginated GET /api/v1/progress and GET to GET /syncs/progress/{document}', async () => {
    const { davUrl, auth, mockCp } = await setupHarness();

    const propfind = await webdavRequest(davUrl, 'PROPFIND', '/Apps/Books/.Moon+/Cache', {
      auth,
      headers: { Depth: '1' },
    });
    assert.equal(propfind.status, 207);
    assert.ok(propfind.body.includes('Foundryside%20-%20Robert%20Jackson%20Bennett.epub.po'));
    assert.ok(propfind.body.includes('Dune%20-%20Frank%20Herbert.epub.po'));
    assert.ok(
      mockCp.requests.some((r) => r.startsWith('GET /api/v1/progress?limit=500&cursor=1')),
      `Expected paginated cursor request, saw: ${mockCp.requests.join(', ')}`
    );

    const getRes = await webdavRequest(
      davUrl,
      'GET',
      '/Apps/Books/.Moon+/Cache/Foundryside%20-%20Robert%20Jackson%20Bennett.epub.po',
      { auth }
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body, '0*15@0#0:28.5%');
    assert.ok(
      mockCp.requests.includes('GET /syncs/progress/25f8abb4f4f5594f02f361726814fea1')
    );
  });

  it('accepts PUT on any .po path, pushes to CrossPoint, preserves Moon+ id, and exposes dir in PROPFIND', async () => {
    const { davUrl, auth, mockCp } = await setupHarness();

    const putRes = await webdavRequest(
      davUrl,
      'PUT',
      '/Any/Custom/Dir/Foundryside%20-%20Robert%20Jackson%20Bennett.epub.po',
      {
        auth,
        body: '1700000000000*4@0#250:55.5%',
      }
    );
    assert.ok(putRes.status === 200 || putRes.status === 201, `Unexpected PUT status: ${putRes.status}`);

    assert.equal(mockCp.puts.length, 1);
    const put = mockCp.puts[0];
    assert.equal(put.headers['x-auth-user'], 'cp-user');
    assert.equal(put.headers['x-auth-key'], md5Hex('cp-pass'));
    assert.deepEqual(put.body, {
      document: '25f8abb4f4f5594f02f361726814fea1',
      progress: 'moonreader:4@0#250',
      percentage: 0.555,
      device: 'MoonReader+',
      device_id: 'moonreader-crosspoint-bridge',
      metadata: {
        filename: 'Foundryside - Robert Jackson Bennett.epub',
        title: 'Foundryside',
        authors: 'Robert Jackson Bennett',
      },
    });

    const getBack = await webdavRequest(
      davUrl,
      'GET',
      '/Any/Custom/Dir/Foundryside%20-%20Robert%20Jackson%20Bennett.epub.po',
      { auth }
    );
    assert.equal(getBack.status, 200);
    assert.equal(getBack.body, '1700000000000*4@0#250:55.5%');

    const propfindCustom = await webdavRequest(davUrl, 'PROPFIND', '/Any/Custom/Dir', {
      auth,
      headers: { Depth: '1' },
    });
    assert.equal(propfindCustom.status, 207);
    assert.ok(propfindCustom.body.includes('Foundryside%20-%20Robert%20Jackson%20Bennett.epub.po'));
  });

  it('creates a deterministic filename MD5 document id for unseen books and rejects malformed .po writes', async () => {
    const { davUrl, auth, mockCp } = await setupHarness();

    const putNew = await webdavRequest(
      davUrl,
      'PUT',
      '/Brand%20New%20Book%20-%20Jane%20Doe.epub.po',
      {
        auth,
        body: '999*1@0#42:12.3%',
      }
    );
    assert.ok(putNew.status === 200 || putNew.status === 201);
    assert.equal(mockCp.puts.length, 1);
    assert.equal(mockCp.puts[0].body.document, md5Hex('Brand New Book - Jane Doe.epub'));
    assert.equal(mockCp.puts[0].body.progress, 'moonreader:1@0#42');
    assert.equal(mockCp.puts[0].body.percentage, 0.123);

    const badPut = await webdavRequest(davUrl, 'PUT', '/Bad.epub.po', {
      auth,
      body: 'not-valid-po',
    });
    assert.equal(badPut.status, 403);
    assert.equal(mockCp.puts.length, 1);
  });

  it('stores non-bridge files locally in DATA_DIR/files/<userId> without touching CrossPoint', async () => {
    const { davUrl, auth, mockCp, dataDir, defaultUserId } = await setupHarness();

    const putCountBefore = mockCp.puts.length;
    const mkcol = await webdavRequest(davUrl, 'MKCOL', '/Apps/Books/.Moon+/Cache/notes', { auth });
    assert.equal(mkcol.status, 201);

    const putAn = await webdavRequest(
      davUrl,
      'PUT',
      '/Apps/Books/.Moon+/Cache/notes/Foundryside.epub.an',
      { auth, body: 'highlight-data-123' }
    );
    assert.equal(putAn.status, 201);
    assert.equal(mockCp.puts.length, putCountBefore);

    const diskPath = path.join(
      dataDir,
      'files',
      String(defaultUserId),
      'Apps',
      'Books',
      '.Moon+',
      'Cache',
      'notes',
      'Foundryside.epub.an'
    );
    assert.equal(fs.readFileSync(diskPath, 'utf8'), 'highlight-data-123');

    const getAn = await webdavRequest(
      davUrl,
      'GET',
      '/Apps/Books/.Moon+/Cache/notes/Foundryside.epub.an',
      { auth }
    );
    assert.equal(getAn.status, 200);
    assert.equal(getAn.body, 'highlight-data-123');

    const delAn = await webdavRequest(
      davUrl,
      'DELETE',
      '/Apps/Books/.Moon+/Cache/notes/Foundryside.epub.an',
      { auth }
    );
    assert.equal(delAn.status, 200);
    assert.equal(fs.existsSync(diskPath), false);
  });

  it('logs WebDAV and CrossPoint errors when NODE_ENV is development', async () => {
    const logged: Array<{ message: string; error: unknown }> = [];
    const { davUrl, auth, mockCp } = await setupHarness({
      nodeEnv: 'development',
      onError: (message, error) => logged.push({ message, error }),
    });

    // 1. Unauthenticated request (401)
    const unauth = await webdavRequest(davUrl, 'PROPFIND', '/Apps/Books/.Moon+/Cache', {
      headers: { Depth: '1' },
    });
    assert.equal(unauth.status, 401);
    assert.ok(logged.some((entry) => entry.message.includes('PROPFIND') && entry.message.includes('401')));

    // 2. Malformed .po write (403 with Error object)
    const badPut = await webdavRequest(davUrl, 'PUT', '/Bad.epub.po', {
      auth,
      body: 'not-valid-po',
    });
    assert.equal(badPut.status, 403);
    assert.ok(
      logged.some(
        (entry) =>
          entry.message.includes('PUT') &&
          entry.message.includes('403') &&
          entry.error instanceof Error
      )
    );

    // 3. Upstream CrossPoint 500 error during GET (after warming progress list cache)
    const propfind = await webdavRequest(davUrl, 'PROPFIND', '/Apps/Books/.Moon+/Cache', {
      auth,
      headers: { Depth: '1' },
    });
    assert.equal(propfind.status, 207);

    mockCp.failNextRequest = {
      status: 500,
      body: JSON.stringify({ message: 'Upstream failure' }),
      pathPrefix: '/syncs/progress/',
    };
    const failedGet = await webdavRequest(
      davUrl,
      'GET',
      '/Apps/Books/.Moon+/Cache/Foundryside%20-%20Robert%20Jackson%20Bennett.epub.po',
      { auth }
    );
    assert.equal(failedGet.status, 500);
    assert.ok(
      logged.some(
        (entry) =>
          entry.message.includes('GET') &&
          entry.message.includes('500') &&
          entry.error instanceof CrossPointApiError &&
          entry.error.status === 500
      )
    );
  });

  it('does not invoke error logging when NODE_ENV is production', async () => {
    const logged: Array<{ message: string; error: unknown }> = [];
    const { davUrl, auth } = await setupHarness({
      nodeEnv: 'production',
      onError: (message, error) => logged.push({ message, error }),
    });

    const unauth = await webdavRequest(davUrl, 'PROPFIND', '/Apps/Books/.Moon+/Cache', {
      headers: { Depth: '1' },
    });
    assert.equal(unauth.status, 401);

    const badPut = await webdavRequest(davUrl, 'PUT', '/Bad.epub.po', {
      auth,
      body: 'not-valid-po',
    });
    assert.equal(badPut.status, 403);
    assert.equal(logged.length, 0);
  });

  it('persists book records and custom po_dirs across store and server restarts', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cp-restart-'));
    const mockCp = new MockCrossPointServer('cp-user', 'cp-pass');
    const cpUrl = await mockCp.start();

    const config: Config = {
      webdavUsername: 'dav-user',
      webdavPassword: 'dav-pass',
      crosspointUsername: 'cp-user',
      crosspointPassword: 'cp-pass',
      crosspointUrl: cpUrl,
      crosspointDevice: 'MoonReader+',
      crosspointDeviceId: 'moonreader-crosspoint-bridge',
      port: 0,
      host: '127.0.0.1',
      dataDir,
      progressCacheTtlMs: 5000,
      nodeEnv: 'test',
    };

    let store1: BridgeStore | undefined;
    let webdav1: BridgeServerHandle | undefined;
    let store2: BridgeStore | undefined;
    let webdav2: BridgeServerHandle | undefined;

    cleanups.push(async () => {
      if (webdav2) await webdav2.stop();
      store2?.close();
      if (webdav1) await webdav1.stop();
      store1?.close();
      await mockCp.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const auth = basicAuth('dav-user', 'dav-pass');

    store1 = new BridgeStore(dataDir);
    const user1 = store1.ensureUser({
      username: config.webdavUsername,
      crosspointUsername: config.crosspointUsername,
    });
    webdav1 = createBridgeWebDAVServer({
      config,
      fileSystem: new BridgeFileSystem(store1, CrossPointClient.fromConfig(config), {
        defaultUserId: user1.id,
      }),
    });
    const { port: port1 } = await webdav1.start();

    const putRes = await webdavRequest(
      `http://127.0.0.1:${port1}`,
      'PUT',
      '/Custom/RestartDir/Dune%20-%20Frank%20Herbert.epub.po',
      { auth, body: '987654321*3@0#120:42.0%' }
    );
    assert.ok(putRes.status === 200 || putRes.status === 201);

    await webdav1.stop();
    webdav1 = undefined;
    store1.close();
    store1 = undefined;

    store2 = new BridgeStore(dataDir);
    const user2 = store2.ensureUser({
      username: config.webdavUsername,
      crosspointUsername: config.crosspointUsername,
    });
    assert.equal(user2.id, user1.id);
    webdav2 = createBridgeWebDAVServer({
      config,
      fileSystem: new BridgeFileSystem(store2, CrossPointClient.fromConfig(config), {
        defaultUserId: user2.id,
      }),
    });
    const { port: port2 } = await webdav2.start();
    const davUrl2 = `http://127.0.0.1:${port2}`;

    const propfind = await webdavRequest(davUrl2, 'PROPFIND', '/Custom/RestartDir', {
      auth,
      headers: { Depth: '1' },
    });
    assert.equal(propfind.status, 207);
    assert.ok(propfind.body.includes('Dune%20-%20Frank%20Herbert.epub.po'));

    const getRes = await webdavRequest(
      davUrl2,
      'GET',
      '/Custom/RestartDir/Dune%20-%20Frank%20Herbert.epub.po',
      { auth }
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body, '987654321*3@0#120:42.0%');
  });
});
