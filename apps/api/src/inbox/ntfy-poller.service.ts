import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SHAZAM_INBOX_MAX_BYTES, shazamInboxSchema } from '@crossfade/shared';
import { eq } from 'drizzle-orm';
import { DB, type Db } from '../db/db.js';
import { settings, users } from '../db/schema.js';
import { InboxService } from './inbox.service.js';

export const POLL_EVERY_MS = 2 * 60_000;
export const MAX_PER_POLL = 50;
export const MAX_PER_DAY = 200;
const CURSOR_KEY = 'inbox.ntfy';

export interface NtfyConfig {
  /** Topic URL, e.g. https://ntfy.example/shazam-abc123 */
  url: string;
  /** Subscribe-only access token. */
  token: string;
  /** Crossfade username the Shazams belong to. */
  username: string;
}

interface CursorState {
  cursor: string | null;
  day: string;
  dayCount: number;
  /** Set while backing off after HTTP 429. */
  pauseUntil?: number;
}

export interface PollResult {
  fetched: number;
  accepted: number;
  rejected: number;
  capped: 'poll' | 'day' | null;
  status: number | null;
}

export function ntfyConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NtfyConfig | null {
  const url = env.NTFY_INBOX_URL?.trim();
  const token = env.NTFY_INBOX_TOKEN?.trim();
  const username = env.NTFY_INBOX_USER?.trim().toLowerCase();
  if (!url || !token || !username) return null;
  if (!/^https?:\/\/[^\s/]+\/[A-Za-z0-9_-]{1,64}$/.test(url)) throw new Error('NTFY_INBOX_URL must be <base>/<topic>');
  return { url, token, username };
}

/**
 * Pulls Shazams that the iPhone/Watch Shortcut published to a private ntfy topic. ntfy is the only
 * internet-facing piece; Crossfade polls it, nothing calls in. Each message goes through the same
 * validator as the HTTP inbox. Caps (50 a poll, 200 a day) bound the damage of a leaked publish token.
 */
@Injectable()
export class NtfyPollerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NtfyPollerService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private config: NtfyConfig | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly inbox: InboxService,
  ) {}

  onApplicationBootstrap() {
    if (process.env.WORKER_DISABLED === '1') return;
    try {
      this.config = ntfyConfigFromEnv();
    } catch (err) {
      this.logger.error(`Shazam inbox polling is off: ${(err as Error).message}`);
      return;
    }
    if (!this.config) return;
    this.logger.log(`Polling the Shazam inbox topic every ${POLL_EVERY_MS / 60_000} minutes`);
    this.timer = setInterval(() => void this.tick(), POLL_EVERY_MS);
    setTimeout(() => void this.tick(), 15_000).unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running || !this.config) return;
    this.running = true;
    try {
      const r = await this.poll(this.config);
      if (r.accepted || r.rejected || r.capped) this.logger.log(`Shazam inbox: ${r.accepted} added, ${r.rejected} rejected${r.capped ? `, capped (${r.capped})` : ''}`);
    } catch (err) {
      this.logger.warn(`Shazam inbox poll failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async poll(config: NtfyConfig, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<PollResult> {
    const result: PollResult = { fetched: 0, accepted: 0, rejected: 0, capped: null, status: null };
    const state = this.state(now);
    if (state.pauseUntil && now < state.pauseUntil) return result;
    if (state.dayCount >= MAX_PER_DAY) {
      result.capped = 'day';
      return result;
    }
    const user = this.db.select({ id: users.id }).from(users).where(eq(users.username, config.username)).get();
    if (!user) throw new Error(`no Crossfade user named ${config.username}`);

    const url = `${config.url}/json?poll=1&since=${encodeURIComponent(state.cursor ?? 'all')}`;
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${config.token}` }, signal: AbortSignal.timeout(20_000) });
    result.status = res.status;
    if (res.status === 429) {
      this.save({ ...state, pauseUntil: now + 15 * 60_000 });
      throw new Error('ntfy is rate-limiting; backing off for 15 minutes');
    }
    if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}`);

    const lines = (await res.text()).split('\n').filter((l) => l.trim());
    let cursor = state.cursor;
    let dayCount = state.dayCount;
    for (const line of lines) {
      let msg: { id?: unknown; event?: unknown; message?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event !== 'message' || typeof msg.id !== 'string') continue;
      if (result.fetched >= MAX_PER_POLL) {
        result.capped = 'poll';
        break;
      }
      if (dayCount >= MAX_PER_DAY) {
        result.capped = 'day';
        break;
      }
      result.fetched++;
      dayCount++;
      cursor = msg.id;
      const body = typeof msg.message === 'string' ? msg.message : '';
      const parsed = body.length <= SHAZAM_INBOX_MAX_BYTES ? safeJson(body) : undefined;
      const valid = parsed === undefined ? null : shazamInboxSchema.safeParse(parsed);
      if (!valid?.success) {
        result.rejected++;
        continue;
      }
      this.inbox.ingest(user.id, valid.data, now);
      result.accepted++;
    }
    this.save({ cursor, day: state.day, dayCount });
    return result;
  }

  private state(now: number): CursorState {
    const day = new Date(now).toISOString().slice(0, 10);
    const stored = this.db.select().from(settings).where(eq(settings.key, CURSOR_KEY)).get()?.value as CursorState | undefined;
    if (!stored) return { cursor: null, day, dayCount: 0 };
    return stored.day === day ? stored : { ...stored, day, dayCount: 0 };
  }

  private save(state: CursorState) {
    this.db
      .insert(settings)
      .values({ key: CURSOR_KEY, value: state })
      .onConflictDoUpdate({ target: settings.key, set: { value: state } })
      .run();
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
