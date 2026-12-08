import crypto from 'node:crypto';
import type { Config } from '../config.js';
import type {
  CrossPointKosyncProgress,
  CrossPointProgressItem,
  CrossPointProgressListResponse,
  CrossPointPutProgressInput,
  CrossPointPutProgressResponse,
} from './types.js';

export function md5Hex(value: string): string {
  return crypto.createHash('md5').update(value, 'utf8').digest('hex');
}

export class CrossPointApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, url: string, body: string) {
    super(`CrossPoint API ${status} for ${url}: ${body}`);
    this.name = 'CrossPointApiError';
    this.status = status;
    this.body = body;
  }
}

export interface CrossPointClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  device: string;
  deviceId: string;
  progressCacheTtlMs?: number;
  fetchFn?: typeof fetch;
}

export class CrossPointClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly authKey: string;
  private readonly device: string;
  private readonly deviceId: string;
  private readonly progressCacheTtlMs: number;
  private readonly fetchFn: typeof fetch;

  private cachedItems: CrossPointProgressItem[] | null = null;
  private cacheExpiresAt = 0;
  private inFlightList: Promise<CrossPointProgressItem[]> | null = null;

  constructor(options: CrossPointClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.username = options.username;
    this.authKey = md5Hex(options.password);
    this.device = options.device;
    this.deviceId = options.deviceId;
    this.progressCacheTtlMs = options.progressCacheTtlMs ?? 5000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  static fromConfig(config: Config, fetchFn?: typeof fetch): CrossPointClient {
    return new CrossPointClient({
      baseUrl: config.crosspointUrl,
      username: config.crosspointUsername,
      password: config.crosspointPassword,
      device: config.crosspointDevice,
      deviceId: config.crosspointDeviceId,
      progressCacheTtlMs: config.progressCacheTtlMs,
      fetchFn,
    });
  }

  private headers(): Record<string, string> {
    return {
      'x-auth-user': this.username,
      'x-auth-key': this.authKey,
      'Content-Type': 'application/json',
    };
  }

  private async requestJson<T>(pathAndQuery: string, init: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${pathAndQuery}`;
    const response = await this.fetchFn(url, {
      ...init,
      headers: {
        ...this.headers(),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const text = await response.text();
    if (!response.ok) {
      throw new CrossPointApiError(response.status, url, text);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async checkAuth(): Promise<boolean> {
    const url = `${this.baseUrl}/users/auth`;
    const response = await this.fetchFn(url, {
      method: 'GET',
      headers: this.headers(),
    });
    return response.ok;
  }

  invalidateCache(): void {
    this.cachedItems = null;
    this.cacheExpiresAt = 0;
  }

  async listAllProgress(options: { bypassCache?: boolean } = {}): Promise<CrossPointProgressItem[]> {
    const now = Date.now();
    if (
      !options.bypassCache &&
      this.progressCacheTtlMs > 0 &&
      this.cachedItems !== null &&
      now < this.cacheExpiresAt
    ) {
      return this.cachedItems;
    }

    if (this.inFlightList) {
      return this.inFlightList;
    }

    this.inFlightList = this.fetchAllProgressPages().finally(() => {
      this.inFlightList = null;
    });

    const items = await this.inFlightList;
    if (this.progressCacheTtlMs > 0) {
      this.cachedItems = items;
      this.cacheExpiresAt = Date.now() + this.progressCacheTtlMs;
    }
    return items;
  }

  private async fetchAllProgressPages(): Promise<CrossPointProgressItem[]> {
    const all: CrossPointProgressItem[] = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();

    while (true) {
      const query: string = cursor
        ? `/api/v1/progress?limit=500&cursor=${encodeURIComponent(cursor)}`
        : '/api/v1/progress?limit=500';
      const page: CrossPointProgressListResponse = await this.requestJson<CrossPointProgressListResponse>(
        query,
        {
          method: 'GET',
        }
      );
      if (Array.isArray(page.items)) {
        all.push(...page.items);
      }
      if (!page.next || seenCursors.has(page.next)) {
        break;
      }
      seenCursors.add(page.next);
      cursor = page.next;
    }

    return all;
  }

  async getProgress(document: string): Promise<CrossPointKosyncProgress | null> {
    const data = await this.requestJson<Partial<CrossPointKosyncProgress>>(
      `/syncs/progress/${encodeURIComponent(document)}`,
      { method: 'GET' }
    );
    if (!data || typeof data.progress !== 'string' || typeof data.percentage !== 'number') {
      return null;
    }
    return data as CrossPointKosyncProgress;
  }

  async putProgress(input: CrossPointPutProgressInput): Promise<CrossPointPutProgressResponse> {
    const body: Record<string, unknown> = {
      document: input.document,
      progress: input.progress,
      percentage: input.percentage,
      device: this.device,
      device_id: this.deviceId,
    };
    if (input.metadata) {
      body.metadata = input.metadata;
    }

    const result = await this.requestJson<CrossPointPutProgressResponse>('/syncs/progress', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    this.invalidateCache();
    return result;
  }
}
