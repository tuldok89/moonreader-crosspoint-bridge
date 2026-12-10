import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import webdavServer, { type v2 as webdavTypes } from 'webdav-server';
import { CrossPointClient, md5Hex } from '../crosspoint/client.js';
import type { CrossPointProgressItem } from '../crosspoint/types.js';
import { isPoPath, parsePo, parsePoFilename } from '../moonreader/po.js';
import { crossPointToPo, poToCrossPointProgress } from '../moonreader/position.js';
import { BridgeStore, normalizeWebDavPath } from '../state/store.js';

const { v2: webdav } = webdavServer;

class BridgeSerializer implements webdavTypes.FileSystemSerializer {
  uid(): string {
    return 'MoonReaderCrossPointBridgeFS-1.0.0';
  }

  serialize(
    _fs: webdavTypes.FileSystem,
    callback: webdavTypes.ReturnCallback<unknown>
  ): void {
    callback(undefined, {});
  }

  unserialize(
    _serializedData: unknown,
    callback: webdavTypes.ReturnCallback<webdavTypes.FileSystem>
  ): void {
    callback(new Error('BridgeFileSystem cannot be unserialized'));
  }
}

interface ResourceMeta {
  locks: webdavTypes.ILockManager;
  props: webdavTypes.IPropertyManager;
}

export interface BridgeFileSystemOptions {
  defaultUserId: number;
  onError?: (message: string, error: unknown) => void;
}

export class BridgeFileSystem extends webdav.FileSystem {
  private readonly store: BridgeStore;
  private readonly crosspoint: CrossPointClient;
  private readonly defaultUserId: number;
  private readonly onError?: (message: string, error: unknown) => void;
  private readonly resources = new Map<string, ResourceMeta>();
  private readonly pendingPoCreates = new Set<string>();
  private readonly getBufferCache = new WeakMap<IncomingMessage, Map<string, Buffer>>();

  constructor(
    store: BridgeStore,
    crosspoint: CrossPointClient,
    options: BridgeFileSystemOptions
  ) {
    super(new BridgeSerializer());
    this.doNotSerialize();
    this.store = store;
    this.crosspoint = crosspoint;
    this.defaultUserId = options.defaultUserId;
    this.onError = options.onError;
  }

  private resolveUserId(_ctx?: webdavTypes.RequestContext): number {
    return this.defaultUserId;
  }

  private resourceKey(userId: number, normalizedPath: string): string {
    return `${userId}:${normalizedPath}`;
  }

  private getMeta(userId: number, normalizedPath: string): ResourceMeta {
    const key = this.resourceKey(userId, normalizedPath);
    let meta = this.resources.get(key);
    if (!meta) {
      meta = {
        locks: new webdav.LocalLockManager(),
        props: new webdav.LocalPropertyManager(),
      };
      this.resources.set(key, meta);
    }
    return meta;
  }

  private requestMethod(ctx: webdavTypes.RequestContext): string | undefined {
    const httpCtx = ctx as Partial<webdavTypes.HTTPRequestContext>;
    return httpCtx.request?.method?.toUpperCase();
  }

  private incomingRequest(ctx: webdavTypes.RequestContext): IncomingMessage | undefined {
    const httpCtx = ctx as Partial<webdavTypes.HTTPRequestContext>;
    return httpCtx.request;
  }

  private async statLocal(userId: number, webdavPath: string): Promise<fs.Stats | null> {
    const localPath = this.store.resolveLocalFilePath(userId, webdavPath);
    try {
      return await fs.promises.stat(localPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }
      throw err;
    }
  }

  private async findMatchedProgressItem(
    userId: number,
    poBasename: string
  ): Promise<{ document: string; item: CrossPointProgressItem } | null> {
    const items = await this.crosspoint.listAllProgress();
    const document = this.store.resolveDocumentForPo(userId, poBasename, items);
    if (!document) return null;
    const item = items.find((i) => i.document === document);
    if (!item) return null;
    return { document, item };
  }

  private renderPoFromItem(userId: number, document: string, item: CrossPointProgressItem): Buffer {
    const poText = crossPointToPo({
      progress: item.progress,
      percentage: item.percentage,
      moonId: this.store.getMoonId(userId, document),
    });
    return Buffer.from(poText, 'utf8');
  }

  private async renderPoForGetRequest(
    ctx: webdavTypes.RequestContext,
    userId: number,
    normalizedPath: string
  ): Promise<Buffer | null> {
    const cacheKey = this.resourceKey(userId, normalizedPath);
    const req = this.incomingRequest(ctx);
    if (req) {
      const cached = this.getBufferCache.get(req)?.get(cacheKey);
      if (cached) return cached;
    }

    const basename = path.posix.basename(normalizedPath);
    const items = await this.crosspoint.listAllProgress();
    const document = this.store.resolveDocumentForPo(userId, basename, items);
    if (!document) return null;

    const progress = await this.crosspoint.getProgress(document);
    if (!progress) return null;

    const poText = crossPointToPo({
      progress: progress.progress,
      percentage: progress.percentage,
      moonId: this.store.getMoonId(userId, document),
    });
    const buffer = Buffer.from(poText, 'utf8');

    if (req) {
      let byPath = this.getBufferCache.get(req);
      if (!byPath) {
        byPath = new Map();
        this.getBufferCache.set(req, byPath);
      }
      byPath.set(cacheKey, buffer);
    }

    return buffer;
  }

  private async resolveType(
    userId: number,
    normalizedPath: string
  ): Promise<webdavTypes.ResourceType | null> {
    if (this.pendingPoCreates.has(this.resourceKey(userId, normalizedPath))) {
      return webdav.ResourceType.File;
    }

    if (isPoPath(normalizedPath)) {
      const parentDir = normalizeWebDavPath(path.posix.dirname(normalizedPath));
      const parentExists =
        this.store.isVirtualDirectory(userId, parentDir) ||
        Boolean((await this.statLocal(userId, parentDir))?.isDirectory());
      if (!parentExists) {
        return null;
      }

      const basename = path.posix.basename(normalizedPath);
      const matched = await this.findMatchedProgressItem(userId, basename);
      if (matched) {
        return webdav.ResourceType.File;
      }
      if (this.store.resolveDocumentForPo(userId, basename, []) !== null) {
        return webdav.ResourceType.File;
      }
      return null;
    }

    const st = await this.statLocal(userId, normalizedPath);
    if (st) {
      return st.isDirectory() ? webdav.ResourceType.Directory : webdav.ResourceType.File;
    }
    if (this.store.isVirtualDirectory(userId, normalizedPath)) {
      return webdav.ResourceType.Directory;
    }
    return null;
  }

  override create(
    ctx: webdavTypes.RequestContext,
    path: webdavTypes.Path | string,
    type: webdavTypes.ResourceType,
    callback: webdavTypes.SimpleCallback
  ): void;
  override create(
    ctx: webdavTypes.RequestContext,
    path: webdavTypes.Path | string,
    type: webdavTypes.ResourceType,
    createIntermediates: boolean,
    callback: webdavTypes.SimpleCallback
  ): void;
  override create(
    ctx: webdavTypes.RequestContext,
    _path: webdavTypes.Path | string,
    type: webdavTypes.ResourceType,
    _createIntermediates: boolean | webdavTypes.SimpleCallback,
    _callback?: webdavTypes.SimpleCallback
  ): void {
    const pathStr = typeof _path === 'string' ? _path : _path.toString();
    if (type.isFile && isPoPath(pathStr)) {
      const cb = typeof _createIntermediates === 'function' ? _createIntermediates : _callback!;
      super.create(ctx, _path, type, true, cb);
      return;
    }
    if (typeof _createIntermediates === 'function') {
      super.create(ctx, _path, type, _createIntermediates);
    } else {
      super.create(ctx, _path, type, _createIntermediates, _callback!);
    }
  }

  protected override _fastExistCheck(
    ctx: webdavTypes.RequestContext,
    davPath: webdavTypes.Path,
    callback: (exists: boolean) => void
  ): void {
    const userId = this.resolveUserId(ctx);
    const normalized = normalizeWebDavPath(davPath.toString());
    this.resolveType(userId, normalized)
      .then((t) => callback(t !== null))
      .catch((err: unknown) => {
        this.onError?.(`_fastExistCheck failed for ${normalized}`, err);
        callback(false);
      });
  }

  protected override _type(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.TypeInfo,
    callback: webdavTypes.ReturnCallback<webdavTypes.ResourceType>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    this.resolveType(userId, normalized)
      .then((t) => {
        if (!t) {
          callback(webdav.Errors.ResourceNotFound);
          return;
        }
        callback(undefined, t);
      })
      .catch((err: Error) => callback(err));
  }

  protected override _readDir(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.ReadDirInfo,
    callback: webdavTypes.ReturnCallback<string[] | webdavTypes.Path[]>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    (async () => {
      const entries = new Set<string>();

      const localDir = this.store.resolveLocalFilePath(userId, normalized);
      try {
        const diskEntries = await fs.promises.readdir(localDir);
        for (const name of diskEntries) {
          entries.add(name);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw err;
        }
      }

      for (const childDir of this.store.virtualChildDirs(userId, normalized)) {
        entries.add(childDir);
      }

      if (this.store.isPoDirectory(userId, normalized)) {
        const items = await this.crosspoint.listAllProgress();
        for (const item of items) {
          entries.add(this.store.poFilenameForItem(userId, item));
        }
      }

      return [...entries];
    })()
      .then((list) => callback(undefined, list))
      .catch((err: Error) => callback(err));
  }

  protected override _size(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.SizeInfo,
    callback: webdavTypes.ReturnCallback<number>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    if (this.pendingPoCreates.has(this.resourceKey(userId, normalized))) {
      callback(undefined, 0);
      return;
    }

    if (isPoPath(normalized)) {
      (async () => {
        const method = this.requestMethod(ctx.context);
        if (method === 'GET' || method === 'HEAD') {
          const buf = await this.renderPoForGetRequest(ctx.context, userId, normalized);
          if (!buf) {
            throw webdav.Errors.ResourceNotFound;
          }
          return buf.length;
        }

        const matched = await this.findMatchedProgressItem(userId, path.posix.basename(normalized));
        if (!matched) {
          throw webdav.Errors.ResourceNotFound;
        }
        return this.renderPoFromItem(userId, matched.document, matched.item).length;
      })()
        .then((size) => callback(undefined, size))
        .catch((err: Error) => callback(err));
      return;
    }

    this.statLocal(userId, normalized)
      .then((st) => {
        if (!st) {
          if (this.store.isVirtualDirectory(userId, normalized)) {
            callback(undefined, 0);
            return;
          }
          callback(webdav.Errors.ResourceNotFound);
          return;
        }
        callback(undefined, st.isDirectory() ? 0 : st.size);
      })
      .catch((err: Error) => callback(err));
  }

  protected override _lastModifiedDate(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.LastModifiedDateInfo,
    callback: webdavTypes.ReturnCallback<number>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    if (isPoPath(normalized)) {
      this.findMatchedProgressItem(userId, path.posix.basename(normalized))
        .then((matched) => {
          if (matched) {
            callback(undefined, matched.item.timestamp * 1000);
            return;
          }
          const rec = this.store.getBookRecord(
            userId,
            this.store.resolveDocumentForPo(userId, path.posix.basename(normalized), []) ?? ''
          );
          if (rec) {
            callback(undefined, rec.updatedAt * 1000);
            return;
          }
          callback(webdav.Errors.ResourceNotFound);
        })
        .catch((err: Error) => callback(err));
      return;
    }

    this.statLocal(userId, normalized)
      .then((st) => {
        if (st) {
          callback(undefined, st.mtimeMs);
          return;
        }
        if (this.store.isVirtualDirectory(userId, normalized)) {
          callback(undefined, Date.now());
          return;
        }
        callback(webdav.Errors.ResourceNotFound);
      })
      .catch((err: Error) => callback(err));
  }

  protected override _etag(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.ETagInfo,
    callback: webdavTypes.ReturnCallback<string>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    if (isPoPath(normalized)) {
      this.findMatchedProgressItem(userId, path.posix.basename(normalized))
        .then((matched) => {
          if (!matched) {
            callback(webdav.Errors.ResourceNotFound);
            return;
          }
          const { item } = matched;
          const tag = md5Hex(`${item.document}:${item.timestamp}:${item.percentage}`);
          callback(undefined, `"${tag}"`);
        })
        .catch((err: Error) => callback(err));
      return;
    }

    this.statLocal(userId, normalized)
      .then((st) => {
        if (st) {
          callback(undefined, `"${md5Hex(`${st.mtimeMs}:${st.size}`)}"`);
          return;
        }
        if (this.store.isVirtualDirectory(userId, normalized)) {
          callback(undefined, `"${md5Hex(normalized)}"`);
          return;
        }
        callback(webdav.Errors.ResourceNotFound);
      })
      .catch((err: Error) => callback(err));
  }

  protected override _mimeType(
    davPath: webdavTypes.Path,
    _ctx: webdavTypes.MimeTypeInfo,
    callback: webdavTypes.ReturnCallback<string>
  ): void {
    const normalized = normalizeWebDavPath(davPath.toString());
    if (isPoPath(normalized)) {
      callback(undefined, 'text/plain; charset=utf-8');
      return;
    }
    callback(undefined, 'application/octet-stream');
  }

  protected override _create(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.CreateInfo,
    callback: webdavTypes.SimpleCallback
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    if (ctx.type.isDirectory) {
      const localDir = this.store.resolveLocalFilePath(userId, normalized);
      fs.promises
        .mkdir(localDir, { recursive: true })
        .then(() => callback(undefined))
        .catch((err: Error) => callback(err));
      return;
    }

    if (isPoPath(normalized)) {
      this.pendingPoCreates.add(this.resourceKey(userId, normalized));
      callback(undefined);
      return;
    }

    const localFile = this.store.resolveLocalFilePath(userId, normalized);
    fs.promises
      .mkdir(path.dirname(localFile), { recursive: true })
      .then(() => fs.promises.writeFile(localFile, Buffer.alloc(0), { flag: 'wx' }))
      .then(() => callback(undefined))
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') {
          callback(webdav.Errors.ResourceAlreadyExists);
          return;
        }
        callback(err);
      });
  }

  protected override _delete(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.DeleteInfo,
    callback: webdavTypes.SimpleCallback
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    const key = this.resourceKey(userId, normalized);
    this.pendingPoCreates.delete(key);

    if (isPoPath(normalized)) {
      this.store.removeBookByPoFilename(userId, path.posix.basename(normalized));
      this.resources.delete(key);
      callback(undefined);
      return;
    }

    const localTarget = this.store.resolveLocalFilePath(userId, normalized);
    this.statLocal(userId, normalized)
      .then(async (st) => {
        if (!st) {
          if (this.store.isVirtualDirectory(userId, normalized)) {
            throw webdav.Errors.InvalidOperation;
          }
          throw webdav.Errors.ResourceNotFound;
        }
        if (st.isDirectory()) {
          if (ctx.depth === 0) {
            await fs.promises.rmdir(localTarget);
          } else {
            await fs.promises.rm(localTarget, { recursive: true, force: false });
          }
        } else {
          await fs.promises.unlink(localTarget);
        }
        this.resources.delete(key);
      })
      .then(() => callback(undefined))
      .catch((err: Error) => callback(err));
  }

  protected override _openReadStream(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.OpenReadStreamInfo,
    callback: webdavTypes.ReturnCallback<Readable>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());
    if (isPoPath(normalized)) {
      this.renderPoForGetRequest(ctx.context, userId, normalized)
        .then((buf) => {
          if (!buf) {
            callback(webdav.Errors.ResourceNotFound);
            return;
          }
          callback(undefined, Readable.from([buf]));
        })
        .catch((err: Error) => callback(err));
      return;
    }

    const localFile = this.store.resolveLocalFilePath(userId, normalized);
    fs.promises
      .stat(localFile)
      .then((st) => {
        if (!st.isFile()) {
          callback(webdav.Errors.ResourceNotFound);
          return;
        }
        callback(undefined, fs.createReadStream(localFile));
      })
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
          this.onError?.(`_openReadStream stat failed for ${normalized}`, err);
        }
        callback(webdav.Errors.ResourceNotFound);
      });
  }

  protected override _openWriteStream(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.OpenWriteStreamInfo,
    callback: webdavTypes.ReturnCallback<Writable>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    const normalized = normalizeWebDavPath(davPath.toString());

    if (isPoPath(normalized)) {
      const chunks: Buffer[] = [];
      const ws = new Writable({
        write(chunk: Buffer | string, encoding: BufferEncoding, next) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk);
          next();
        },
        final: (next) => {
          this.handlePoWrite(userId, normalized, Buffer.concat(chunks).toString('utf8'))
            .then(() => next())
            .catch((err: Error) => next(err));
        },
        destroy: (err, next) => {
          this.pendingPoCreates.delete(this.resourceKey(userId, normalized));
          next(err);
        },
      });
      callback(undefined, ws);
      return;
    }

    const localFile = this.store.resolveLocalFilePath(userId, normalized);
    fs.promises
      .mkdir(path.dirname(localFile), { recursive: true })
      .then(() => {
        const ws = fs.createWriteStream(localFile);
        callback(undefined, ws);
      })
      .catch((err: Error) => callback(err));
  }

  private async handlePoWrite(
    userId: number,
    normalizedPath: string,
    rawContent: string
  ): Promise<void> {
    this.pendingPoCreates.delete(this.resourceKey(userId, normalizedPath));

    const parsed = parsePo(rawContent);
    if (!parsed) {
      throw webdav.Errors.IllegalArguments;
    }

    const parentDir = normalizeWebDavPath(path.posix.dirname(normalizedPath));
    this.store.recordPoDir(userId, parentDir);
    await fs.promises.mkdir(this.store.resolveLocalFilePath(userId, parentDir), {
      recursive: true,
    });

    const basename = path.posix.basename(normalizedPath);
    const parsedName = parsePoFilename(basename);

    const items = await this.crosspoint.listAllProgress();
    const document =
      this.store.resolveDocumentForPo(userId, basename, items) ??
      this.store.fallbackDocumentId(basename);

    const result = await this.crosspoint.putProgress({
      document,
      progress: poToCrossPointProgress(parsed),
      percentage: parsed.percentage,
      metadata: {
        filename: parsedName.bookFilename,
        title: parsedName.title,
        ...(parsedName.author ? { authors: parsedName.author } : {}),
      },
    });

    this.store.recordBook(userId, {
      document,
      poFilename: basename,
      moonId: parsed.id,
      titleKey: parsedName.titleKey,
      lastPath: normalizedPath,
      updatedAt: result.timestamp,
    });
  }

  protected override _lockManager(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.LockManagerInfo,
    callback: webdavTypes.ReturnCallback<webdavTypes.ILockManager>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    callback(undefined, this.getMeta(userId, normalizeWebDavPath(davPath.toString())).locks);
  }

  protected override _propertyManager(
    davPath: webdavTypes.Path,
    ctx: webdavTypes.PropertyManagerInfo,
    callback: webdavTypes.ReturnCallback<webdavTypes.IPropertyManager>
  ): void {
    const userId = this.resolveUserId(ctx.context);
    callback(undefined, this.getMeta(userId, normalizeWebDavPath(davPath.toString())).props);
  }
}
