import { describe, expect, it } from 'vitest';
import { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import { createApiKeySchema, shazamInboxSchema } from '@crossfade/shared';
import { eq } from 'drizzle-orm';
import { AuthGuard } from '../auth/auth.guard.js';
import type { AuthService } from '../auth/auth.service.js';
import type { AuthContext } from '../auth/auth.types.js';
import { INBOX } from '../auth/decorators.js';
import type { AppConfig } from '../config/config.js';
import { openDatabase, type Db } from '../db/db.js';
import { playlistEntries, playlists, shazamItems, tracks, users } from '../db/schema.js';
import { TracksService } from '../library/tracks.service.js';
import { RateLimiter } from './inbox.controller.js';
import { InboxService } from './inbox.service.js';
import { MAX_PER_DAY, MAX_PER_POLL, NtfyPollerService, ntfyConfigFromEnv } from './ntfy-poller.service.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
const shazam = (over: Record<string, unknown> = {}) => ({
  title: 'Kream (feat. Tyga)',
  artist: 'Iggy Azalea',
  shazamKey: '429945727',
  heardAt: at(0),
  source: 'mac-history',
  ...over,
});

function setup() {
  const db: Db = openDatabase(':memory:').db;
  db.insert(users).values({ id: 'u1', username: 'owner', displayName: 'owner', role: 'admin', createdAt: NOW }).run();
  const tracksSvc = new TracksService(db);
  const inbox = new InboxService(db, tracksSvc);
  const ingest = (over: Record<string, unknown> = {}) => inbox.ingest('u1', shazamInboxSchema.parse(shazam(over)), NOW);
  const row = (id: string) => db.select().from(shazamItems).where(eq(shazamItems.id, id)).get()!;
  return { db, inbox, tracksSvc, ingest, row };
}

// ----------------------------------------------------------------------------- validator

describe('shazamInboxSchema', () => {
  const ok = (v: unknown) => shazamInboxSchema.safeParse(v).success;

  it('accepts a Shortcut and a Mac history item', () => {
    expect(ok(shazam({ source: 'shortcut', appleMusicUrl: 'https://music.apple.com/us/song/kream/1440841566', shazamUrl: 'https://www.shazam.com/track/429945727' }))).toBe(true);
    expect(ok(shazam({ isrc: 'usum71809405', album: 'Survive the Summer' }))).toBe(true);
  });

  it('rejects unknown fields, location included', () => {
    expect(ok(shazam({ latitude: 23.8 }))).toBe(false);
    expect(ok(shazam({ extra: 'x' }))).toBe(false);
  });

  it('strips control characters and caps lengths', () => {
    const v = shazamInboxSchema.parse(shazam({ title: 'Kream\u0000\n  (feat. Tyga)' }));
    expect(v.title).toBe('Kream (feat. Tyga)');
    expect(ok(shazam({ title: 'x'.repeat(201) }))).toBe(false);
    expect(ok(shazam({ title: '\u0000\n' }))).toBe(false);
  });

  it('only takes https links to Apple Music and Shazam', () => {
    expect(ok(shazam({ appleMusicUrl: 'http://music.apple.com/x' }))).toBe(false);
    expect(ok(shazam({ appleMusicUrl: 'https://music.apple.com.evil.test/x' }))).toBe(false);
    expect(ok(shazam({ shazamUrl: 'https://evil.test/shazam.com' }))).toBe(false);
  });

  it('checks ids, ISRCs, sources and times', () => {
    expect(ok(shazam({ shazamKey: '42; drop table' }))).toBe(false);
    expect(ok(shazam({ isrc: 'not-an-isrc' }))).toBe(false);
    expect(ok(shazam({ source: 'email' }))).toBe(false);
    expect(ok(shazam({ heardAt: 'yesterday' }))).toBe(false);
    expect(ok(shazam({ heardAt: new Date(Date.now() + 3_600_000).toISOString() }))).toBe(false);
  });

  it('treats empty strings from Shortcuts as missing and takes the Shazam key from the link', () => {
    const v = shazamInboxSchema.parse(shazam({ shazamKey: '', appleMusicUrl: '', album: ' ', shazamUrl: 'https://www.shazam.com/track/650792825/violet' }));
    expect(v.appleMusicUrl).toBeUndefined();
    expect(v.album).toBeUndefined();
    expect(v.shazamKey).toBe('650792825');
    expect(shazamInboxSchema.parse(shazam({ shazamKey: '1', shazamUrl: 'https://www.shazam.com/track/2' })).shazamKey).toBe('1');
    expect(shazamInboxSchema.safeParse(shazam({ title: '' })).success).toBe(false);
  });

  it('keeps an inbox key on its own', () => {
    expect(createApiKeySchema.safeParse({ name: 'phone', scopes: ['inbox'] }).success).toBe(true);
    expect(createApiKeySchema.safeParse({ name: 'phone', scopes: ['inbox', 'read'] }).success).toBe(false);
  });
});

// ----------------------------------------------------------------------------- dedupe and merge

describe('InboxService', () => {
  it('keys by Shazam key, then ISRC, then artist and title', () => {
    expect(InboxService.dedupeKey({ shazamKey: '1', isrc: 'USUM71809405', title: 'a', artist: 'b' })).toBe('sk:1');
    expect(InboxService.dedupeKey({ isrc: 'USUM71809405', title: 'a', artist: 'b' })).toBe('isrc:USUM71809405');
    expect(InboxService.dedupeKey({ title: 'Kream (feat. Tyga)', artist: 'Iggy Azalea' })).toBe(InboxService.dedupeKey({ title: 'kream', artist: 'IGGY AZALEA' }));
  });

  it('creates a pending item, and a repeat later bumps the count', () => {
    const { ingest, row } = setup();
    const first = ingest();
    expect(first).toMatchObject({ outcome: 'created', state: 'pending' });
    const again = ingest({ heardAt: at(120) });
    expect(again.outcome).toBe('repeat');
    expect(row(first.id).count).toBe(2);
  });

  it('merges the two feeds within 10 minutes into one listen and fills in what was missing', () => {
    const { ingest, row } = setup();
    const a = ingest({ source: 'mac-history' });
    const b = ingest({ source: 'shortcut', heardAt: at(1), appleMusicId: '1440841566' });
    expect(b.outcome).toBe('merged');
    expect(row(a.id)).toMatchObject({ count: 1, appleMusicId: '1440841566' });
    expect(row(a.id).sources.sort()).toEqual(['mac-history', 'shortcut']);
    // Outside the window it's a new listen, even from the other feed.
    expect(ingest({ source: 'mac-history', heardAt: at(30) }).outcome).toBe('repeat');
    expect(row(a.id).count).toBe(2);
  });

  it('ignores an exact retry and counts two Shazams on one device', () => {
    const { ingest, row } = setup();
    const a = ingest();
    expect(ingest().outcome).toBe('duplicate');
    expect(ingest({ heardAt: at(3) }).outcome).toBe('repeat');
    expect(row(a.id).count).toBe(2);
  });

  it('skips Review for songs already liked', () => {
    const { db, ingest } = setup();
    db.insert(tracks).values({ id: 't1', title: 'Kream', artists: ['Iggy Azalea'], titleKey: 'kream', artistKey: 'iggy azalea', isrc: 'USUM71809405', createdAt: NOW }).run();
    db.insert(playlists).values({ id: 'liked', userId: 'u1', name: 'Liked Songs', kind: 'liked', createdAt: NOW, updatedAt: NOW }).run();
    db.insert(playlistEntries).values({ id: 'e1', playlistId: 'liked', trackId: 't1', position: 1, addedAt: NOW, addedFrom: 'ytmusic' }).run();
    expect(ingest({ shazamKey: null, isrc: 'USUM71809405' }).state).toBe('in_liked');
    expect(ingest({ shazamKey: '1', title: 'Kream (feat. Tyga)' }).state).toBe('in_liked');
    expect(ingest({ shazamKey: '2', title: 'Another Song' }).state).toBe('pending');
  });

  it('approve adds to Shazamed once; dismiss is remembered', () => {
    const { db, inbox, ingest } = setup();
    const a = ingest();
    inbox.approve('u1', a.id);
    inbox.approve('u1', a.id);
    const pl = db.select().from(playlists).where(eq(playlists.name, 'Shazamed')).all();
    expect(pl).toHaveLength(1);
    expect(db.select().from(playlistEntries).where(eq(playlistEntries.playlistId, pl[0]!.id)).all()).toHaveLength(1);

    const b = ingest({ shazamKey: '99', title: 'Other' });
    inbox.dismiss('u1', b.id);
    expect(ingest({ shazamKey: '99', title: 'Other', heardAt: at(500) }).state).toBe('dismissed');
    expect(inbox.list('u1')).toHaveLength(0);
  });

  it('dismisses a whole backfill by tag', () => {
    const { inbox, ingest } = setup();
    ingest({ shazamKey: '1', tag: 'backlog' });
    ingest({ shazamKey: '2', tag: 'backlog' });
    ingest({ shazamKey: '3' });
    expect(inbox.dismissTagged('u1', 'backlog')).toBe(2);
    expect(inbox.list('u1')).toHaveLength(1);
  });
});

// ----------------------------------------------------------------------------- ntfy poller

describe('NtfyPollerService', () => {
  const config = { url: 'https://ntfy.example/shazam-test', token: 'tk_sub', username: 'owner' };
  const msg = (id: string, body: unknown) => JSON.stringify({ id, time: 1, event: 'message', topic: 'shazam-test', message: typeof body === 'string' ? body : JSON.stringify(body) });
  const feed = (lines: string[]) => {
    const calls: string[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
      calls.push(`${url} ${(init?.headers as Record<string, string>).authorization}`);
      return new Response(lines.join('\n'), { status: 200 });
    }) as unknown as typeof fetch;
    return { impl, calls };
  };

  it('reads config from the environment and refuses odd URLs', () => {
    expect(ntfyConfigFromEnv({})).toBeNull();
    expect(ntfyConfigFromEnv({ NTFY_INBOX_URL: 'https://ntfy.example/shazam-1', NTFY_INBOX_TOKEN: 't', NTFY_INBOX_USER: 'Owner' })).toEqual({ url: 'https://ntfy.example/shazam-1', token: 't', username: 'owner' });
    expect(() => ntfyConfigFromEnv({ NTFY_INBOX_URL: 'https://ntfy.example/a/b?x', NTFY_INBOX_TOKEN: 't', NTFY_INBOX_USER: 'o' })).toThrow();
  });

  it('validates each message, keeps a cursor and sends the token as a header', async () => {
    const { db, inbox } = setup();
    const poller = new NtfyPollerService(db, inbox);
    const first = feed([
      JSON.stringify({ id: 'open', event: 'open' }),
      msg('m1', shazam({ source: 'shortcut' })),
      msg('m2', { title: 'bad', latitude: 1 }),
      msg('m3', 'not json'),
      msg('m4', shazam({ shazamKey: '7', title: 'Second', source: 'shortcut' })),
    ]);
    const r = await poller.poll(config, first.impl, NOW);
    expect(r).toMatchObject({ fetched: 4, accepted: 2, rejected: 2, capped: null });
    expect(first.calls[0]).toBe('https://ntfy.example/shazam-test/json?poll=1&since=all Bearer tk_sub');
    const second = feed([]);
    await poller.poll(config, second.impl, NOW + 120_000);
    expect(second.calls[0]).toContain('since=m4');
    expect(inbox.list('u1')).toHaveLength(2);
  });

  it(`stops at ${MAX_PER_POLL} a poll and ${MAX_PER_DAY} a day`, async () => {
    const { db, inbox } = setup();
    const poller = new NtfyPollerService(db, inbox);
    const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => msg(`m${from + i}`, shazam({ shazamKey: String(from + i), source: 'shortcut' })));
    const r1 = await poller.poll(config, feed(many(60)).impl, NOW);
    expect(r1).toMatchObject({ accepted: MAX_PER_POLL, capped: 'poll' });
    let total = r1.accepted;
    for (let i = 1; total < MAX_PER_DAY + 10 && i < 10; i++) {
      const r = await poller.poll(config, feed(many(50, i * 100)).impl, NOW + i * 120_000);
      total += r.accepted;
      if (r.capped === 'day') break;
    }
    expect(total).toBe(MAX_PER_DAY);
    const blocked = feed(many(5, 5000));
    expect((await poller.poll(config, blocked.impl, NOW + 30 * 60_000)).capped).toBe('day');
    expect(blocked.calls).toHaveLength(0);
    // A new UTC day starts a new count.
    expect((await poller.poll(config, feed(many(5, 6000)).impl, NOW + 13 * 3_600_000)).accepted).toBe(5);
  });

  it('backs off after HTTP 429', async () => {
    const { db, inbox } = setup();
    const poller = new NtfyPollerService(db, inbox);
    const limited = (async () => new Response('', { status: 429 })) as unknown as typeof fetch;
    await expect(poller.poll(config, limited, NOW)).rejects.toThrow(/rate-limiting/);
    const quiet = feed([]);
    await poller.poll(config, quiet.impl, NOW + 5 * 60_000);
    expect(quiet.calls).toHaveLength(0);
  });
});

// ----------------------------------------------------------------------------- scopes and limits

describe('inbox scope', () => {
  const ctx = (method: string, inboxRoute: boolean, auth: Partial<AuthContext>) => {
    const handler = () => undefined;
    if (inboxRoute) Reflect.defineMetadata(INBOX, true, handler);
    const req = { method, headers: { authorization: 'Bearer cf_x' } } as unknown as Record<string, unknown>;
    return {
      req,
      context: { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => class {} } as unknown as ExecutionContext,
      auth,
    };
  };
  const guard = (auth: Partial<AuthContext>) =>
    new AuthGuard(new Reflector(), { fromApiKey: () => ({ userId: 'u1', role: 'admin', via: 'key', ...auth }) } as unknown as AuthService, {} as AppConfig);

  it('an inbox key reaches the inbox and nothing else', async () => {
    const key = { scopes: ['inbox'] } as Partial<AuthContext>;
    await expect(guard(key).canActivate(ctx('POST', true, key).context)).resolves.toBe(true);
    await expect(guard(key).canActivate(ctx('GET', false, key).context)).rejects.toThrow(/read/);
    await expect(guard(key).canActivate(ctx('POST', false, key).context)).rejects.toThrow(/write/);
  });

  it('read and write keys cannot post to the inbox', async () => {
    const key = { scopes: ['read', 'write'] } as Partial<AuthContext>;
    await expect(guard(key).canActivate(ctx('POST', true, key).context)).rejects.toThrow(/inbox/);
  });

  it('rate-limits per key', () => {
    const rl = new RateLimiter(3, 1);
    expect([rl.take('k', 0), rl.take('k', 0), rl.take('k', 0)]).toEqual([0, 0, 0]);
    expect(rl.take('k', 0)).toBeGreaterThan(0);
    expect(rl.take('other', 0)).toBe(0);
    expect(rl.take('k', 2000)).toBe(0);
  });
});
