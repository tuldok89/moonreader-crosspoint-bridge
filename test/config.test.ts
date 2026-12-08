import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cp-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadConfig', () => {
  it('loads values from .env and applies defaults', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      [
        'WEBDAV_USERNAME=davuser',
        'WEBDAV_PASSWORD=davpass',
        'CROSSPOINT_USERNAME=cpuser',
        'CROSSPOINT_PASSWORD=cppass',
      ].join('\n'),
      'utf8'
    );

    const cfg = loadConfig({ env: {}, envPath });
    assert.equal(cfg.webdavUsername, 'davuser');
    assert.equal(cfg.webdavPassword, 'davpass');
    assert.equal(cfg.crosspointUsername, 'cpuser');
    assert.equal(cfg.crosspointPassword, 'cppass');
    assert.equal(cfg.crosspointUrl, 'https://sync.crosspointreader.com');
    assert.equal(cfg.crosspointDevice, 'MoonReader+');
    assert.equal(cfg.crosspointDeviceId, 'moonreader-crosspoint-bridge');
    assert.equal(cfg.port, 1900);
    assert.equal(cfg.host, '0.0.0.0');
    assert.equal(cfg.progressCacheTtlMs, 5000);
    assert.equal(cfg.nodeEnv, 'production');
  });

  it('gives explicit environment variables precedence over .env', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      [
        'WEBDAV_USERNAME=from-file',
        'WEBDAV_PASSWORD=from-file-pass',
        'CROSSPOINT_USERNAME=cp-file',
        'CROSSPOINT_PASSWORD=cp-file-pass',
        'CROSSPOINT_URL=https://example.invalid/',
        'PORT=1900',
      ].join('\n'),
      'utf8'
    );

    const cfg = loadConfig({
      env: {
        WEBDAV_USERNAME: 'from-env',
        CROSSPOINT_URL: 'https://custom.sync.local///',
        PORT: '8085',
      },
      envPath,
    });

    assert.equal(cfg.webdavUsername, 'from-env');
    assert.equal(cfg.webdavPassword, 'from-file-pass');
    assert.equal(cfg.crosspointUrl, 'https://custom.sync.local');
    assert.equal(cfg.port, 8085);
  });

  it('loads NODE_ENV from .env and gives explicit environment variables precedence', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      [
        'WEBDAV_USERNAME=davuser',
        'WEBDAV_PASSWORD=davpass',
        'CROSSPOINT_USERNAME=cpuser',
        'CROSSPOINT_PASSWORD=cppass',
        'NODE_ENV=development',
      ].join('\n'),
      'utf8'
    );

    const fromFile = loadConfig({ env: {}, envPath });
    assert.equal(fromFile.nodeEnv, 'development');

    const fromEnv = loadConfig({ env: { NODE_ENV: 'production' }, envPath });
    assert.equal(fromEnv.nodeEnv, 'production');
  });

  it('throws when required variables are missing', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, 'WEBDAV_USERNAME=only-one\n', 'utf8');

    assert.throws(
      () => loadConfig({ env: {}, envPath }),
      /Missing required configuration variables: WEBDAV_PASSWORD, CROSSPOINT_USERNAME, CROSSPOINT_PASSWORD/
    );
  });
});
