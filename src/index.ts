import { loadConfig } from './config.js';
import { CrossPointClient } from './crosspoint/client.js';
import { BridgeStore } from './state/store.js';
import { BridgeFileSystem } from './webdav/filesystem.js';
import { createBridgeWebDAVServer } from './webdav/server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const onError =
    config.nodeEnv === 'development'
      ? (message: string, error?: unknown) => {
          if (error !== undefined) {
            console.error(`[webdav:error] ${message}`, error);
          } else {
            console.error(`[webdav:error] ${message}`);
          }
        }
      : undefined;

  const store = new BridgeStore(config.dataDir);
  const defaultUser = store.ensureUser({
    username: config.webdavUsername,
    crosspointUsername: config.crosspointUsername,
  });
  store.migrateLegacyState(defaultUser.id);
  const crosspoint = CrossPointClient.fromConfig(config);
  const fileSystem = new BridgeFileSystem(store, crosspoint, {
    defaultUserId: defaultUser.id,
    onError,
  });

  const webdavHandle = createBridgeWebDAVServer({
    config,
    fileSystem,
    onLog: (line) => console.log(`[webdav] ${line}`),
    onError,
  });

  const { port, host } = await webdavHandle.start();
  console.log(
    `MoonReader-CrossPoint WebDAV bridge listening on http://${host}:${port} -> ${config.crosspointUrl}`
  );

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, shutting down...`);
    await webdavHandle.stop();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start bridge server:', err);
  process.exit(1);
});
