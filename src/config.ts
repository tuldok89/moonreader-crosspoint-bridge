import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

export interface Config {
  webdavUsername: string;
  webdavPassword: string;
  crosspointUsername: string;
  crosspointPassword: string;
  crosspointUrl: string;
  crosspointDevice: string;
  crosspointDeviceId: string;
  port: number;
  host: string;
  dataDir: string;
  progressCacheTtlMs: number;
  nodeEnv: string;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  envPath?: string;
}

function readEnvFile(envPath: string): Record<string, string> {
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    return dotenv.parse(content);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}

function parseInteger(raw: string, name: string, min: number, max: number): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer for ${name}: ${raw}`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

/**
 * Loads configuration from `.env` and environment variables.
 * Explicit environment variables always take precedence over `.env` values.
 */
export function loadConfig(options: LoadConfigOptions = {}): Config {
  const envPath = options.envPath ?? path.resolve(process.cwd(), '.env');
  const fileValues = readEnvFile(envPath);
  const envValues = options.env ?? process.env;

  const merged: Record<string, string | undefined> = { ...fileValues };
  for (const [key, value] of Object.entries(envValues)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  const requiredKeys = [
    'WEBDAV_USERNAME',
    'WEBDAV_PASSWORD',
    'CROSSPOINT_USERNAME',
    'CROSSPOINT_PASSWORD',
  ] as const;

  const missing = requiredKeys.filter((k) => !merged[k] || merged[k]!.trim() === '');
  if (missing.length > 0) {
    throw new Error(`Missing required configuration variables: ${missing.join(', ')}`);
  }

  const crosspointUrl = (merged.CROSSPOINT_URL?.trim() || 'https://sync.crosspointreader.com').replace(
    /\/+$/,
    ''
  );
  const crosspointDevice = merged.CROSSPOINT_DEVICE?.trim() || 'MoonReader+';
  const crosspointDeviceId = merged.CROSSPOINT_DEVICE_ID?.trim() || 'moonreader-crosspoint-bridge';
  const port = parseInteger(merged.PORT ?? '1900', 'PORT', 0, 65535);
  const host = merged.HOST?.trim() || '0.0.0.0';
  const dataDir = path.resolve(merged.DATA_DIR?.trim() || './data');
  const progressCacheTtlMs = parseInteger(
    merged.PROGRESS_CACHE_TTL_MS ?? '5000',
    'PROGRESS_CACHE_TTL_MS',
    0,
    Number.MAX_SAFE_INTEGER
  );
  const nodeEnv = merged.NODE_ENV?.trim() || 'production';

  return {
    webdavUsername: merged.WEBDAV_USERNAME!,
    webdavPassword: merged.WEBDAV_PASSWORD!,
    crosspointUsername: merged.CROSSPOINT_USERNAME!,
    crosspointPassword: merged.CROSSPOINT_PASSWORD!,
    crosspointUrl,
    crosspointDevice,
    crosspointDeviceId,
    port,
    host,
    dataDir,
    progressCacheTtlMs,
    nodeEnv,
  };
}
