import type * as http from 'node:http';
import webdavServer, { type v2 as webdavTypes } from 'webdav-server';
import type { Config } from '../config.js';
import type { BridgeFileSystem } from './filesystem.js';

const { v2: webdav } = webdavServer;

export interface BridgeWebDAVServerOptions {
  config: Config;
  fileSystem: BridgeFileSystem;
  onLog?: (message: string) => void;
}

export interface BridgeServerHandle {
  server: webdavTypes.WebDAVServer;
  start(): Promise<{ port: number; host: string }>;
  stop(): Promise<void>;
}

export function createBridgeWebDAVServer(
  options: BridgeWebDAVServerOptions
): BridgeServerHandle {
  const { config, fileSystem, onLog } = options;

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

  if (onLog) {
    server.afterRequest((ctx, next) => {
      onLog(`${ctx.request.method ?? 'UNKNOWN'} ${ctx.request.url ?? '/'} -> ${ctx.response.statusCode}`);
      next();
    });
  }

  let httpServer: http.Server | undefined;

  return {
    server,
    async start() {
      await new Promise<void>((resolve, reject) => {
        try {
          server.start(config.port, (rawServer) => {
            httpServer = rawServer;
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
