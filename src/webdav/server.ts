import type * as http from 'node:http';
import webdavServer, { type v2 as webdavTypes } from 'webdav-server';
import type { Config } from '../config.js';
import type { BridgeFileSystem } from './filesystem.js';

const { v2: webdav } = webdavServer;

export interface BridgeWebDAVServerOptions {
  config: Config;
  fileSystem: BridgeFileSystem;
  onLog?: (message: string) => void;
  onError?: (message: string, error?: unknown) => void;
}

export interface BridgeServerHandle {
  server: webdavTypes.WebDAVServer;
  start(): Promise<{ port: number; host: string }>;
  stop(): Promise<void>;
}

const defaultErrorLogger = (message: string, error?: unknown): void => {
  if (error !== undefined) {
    console.error(`[webdav:error] ${message}`, error);
  } else {
    console.error(`[webdav:error] ${message}`);
  }
};

export function createBridgeWebDAVServer(
  options: BridgeWebDAVServerOptions
): BridgeServerHandle {
  const { config, fileSystem, onLog } = options;
  const isDevelopment = config.nodeEnv === 'development';
  const errorLogger = isDevelopment ? (options.onError ?? defaultErrorLogger) : undefined;

  const userManager = new webdav.SimpleUserManager();
  const user = userManager.addUser(config.webdavUsername, config.webdavPassword, false);

  const httpAuthentication = new webdav.HTTPBasicAuthentication(
    userManager,
    'MoonReader CrossPoint Bridge'
  );
  const privilegeManager = new webdav.SimplePathPrivilegeManager();
  privilegeManager.setRights(user, '/', ['all']);

  const server = new webdav.WebDAVServer({
    port: config.port,
    hostname: config.host,
    requireAuthentification: true,
    httpAuthentication,
    privilegeManager,
    rootFileSystem: fileSystem,
    maxRequestDepth: 1,
  });

  const loggedRequests = new WeakSet<http.IncomingMessage>();

  if (errorLogger) {
    server.beforeRequest((ctx, next) => {
      const origSetCodeFromError = ctx.setCodeFromError.bind(ctx);
      ctx.setCodeFromError = (error: Error): boolean => {
        const handled = origSetCodeFromError(error);
        loggedRequests.add(ctx.request);
        errorLogger(
          `${ctx.request.method ?? 'UNKNOWN'} ${ctx.request.url ?? '/'} -> ${ctx.response.statusCode}`,
          error
        );
        return handled;
      };
      next();
    });
  }

  if (onLog || errorLogger) {
    server.afterRequest((ctx, next) => {
      const line = `${ctx.request.method ?? 'UNKNOWN'} ${ctx.request.url ?? '/'} -> ${ctx.response.statusCode}`;
      onLog?.(line);
      if (errorLogger && !loggedRequests.has(ctx.request) && ctx.response.statusCode >= 400) {
        loggedRequests.add(ctx.request);
        errorLogger(line);
      }
      next();
    });
  }

  let httpServer: http.Server | undefined;
  let attachedListeners = false;

  return {
    server,
    async start() {
      await new Promise<void>((resolve, reject) => {
        try {
          server.start(config.port, (rawServer) => {
            httpServer = rawServer;
            if (errorLogger && rawServer && !attachedListeners) {
              attachedListeners = true;
              rawServer.prependListener('request', (req, res) => {
                res.on('finish', () => {
                  if (!loggedRequests.has(req) && res.statusCode >= 400) {
                    loggedRequests.add(req);
                    errorLogger(`${req.method ?? 'UNKNOWN'} ${req.url ?? '/'} -> ${res.statusCode}`);
                  }
                });
              });
              rawServer.on('error', (err) => {
                errorLogger('HTTP server error', err);
              });
              rawServer.on('clientError', (err) => {
                errorLogger('HTTP client error', err);
              });
            }
            resolve();
          });
        } catch (err) {
          reject(err);
        }
      });
      const address = httpServer?.address();
      const boundPort =
        typeof address === 'object' && address !== null ? address.port : config.port;
      return { port: boundPort, host: config.host };
    },
    async stop() {
      await server.stopAsync();
    },
  };
}
