import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebhookSchema, updateWebhookSchema } from '@crossfade/shared';
import { CryptoService } from '../common/crypto.service.js';
import type { AppConfig } from '../config/config.js';
import { openDatabase } from '../db/db.js';
import { users, webhooks } from '../db/schema.js';
import type { QueueService } from '../jobs/queue.service.js';
import type { WorkerService } from '../jobs/worker.service.js';
import { WebhooksService } from './webhooks.service.js';

describe('webhook header schema', () => {
  const ok = (headers: Record<string, string>) => createWebhookSchema.safeParse({ url: 'https://ntfy.example/topic', events: ['run.failed'], headers }).success;
  it('accepts a bearer token and simple headers', () => {
    expect(ok({ Authorization: 'Bearer tk_abc', Title: 'Crossfade', Tags: 'warning' })).toBe(true);
  });
  it('refuses multi-line values and odd names', () => {
    expect(ok({ Authorization: 'Bearer x\r\nX-Evil: 1' })).toBe(false);
    expect(ok({ 'Bad Name': 'x' })).toBe(false);
  });
  it("refuses Crossfade's own headers", () => {
    expect(ok({ 'X-Crossfade-Signature': 'sha256=forged' })).toBe(false);
    expect(ok({ 'content-type': 'text/plain' })).toBe(false);
  });
  it('caps the count', () => {
    expect(ok(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`h${i}`, 'v'])))).toBe(false);
  });
  it('lets an update clear them', () => {
    expect(updateWebhookSchema.safeParse({ headers: {} }).success).toBe(true);
  });
});

describe('WebhooksService headers', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const { db } = openDatabase(':memory:');
    db.insert(users).values({ id: 'u1', username: 'owner', displayName: 'owner', role: 'admin', createdAt: Date.now() }).run();
    const crypto = new CryptoService({ secretKey: 'test-secret-key', dataDir: '/nonexistent' } as AppConfig);
    const jobs: { type: string; payload: Record<string, unknown> }[] = [];
    let handler: ((job: { payload: unknown }) => Promise<void>) | undefined;
    const queue = { enqueue: (type: string, payload: Record<string, unknown>) => (jobs.push({ type, payload }), 'job1') } as unknown as QueueService;
    const worker = { register: (_t: string, h: typeof handler) => (handler = h) } as unknown as WorkerService;
    const svc = new WebhooksService(db, crypto, queue, worker);
    svc.onModuleInit();
    return { db, svc, jobs, deliver: (i = 0) => handler!({ payload: jobs[i]!.payload }) };
  }

  it('stores values encrypted, shows names only, and sends them', async () => {
    const { db, svc, jobs, deliver } = setup();
    const hook = svc.create('u1', { url: 'https://ntfy.example/topic', events: ['run.failed'], headers: { Authorization: 'Bearer tk_secret' } });
    expect(hook.headerNames).toEqual(['Authorization']);
    expect(JSON.stringify(svc.list('u1'))).not.toContain('tk_secret');
    expect(db.select().from(webhooks).get()!.headersEnc).not.toContain('tk_secret');

    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    svc.emit('u1', 'run.failed', { playlist: 'Liked' });
    expect(jobs).toHaveLength(1);
    await deliver();
    const headers = fetchMock.mock.calls[0]![1].headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tk_secret');
    expect(headers['x-crossfade-event']).toBe('run.failed');
    expect(headers['content-type']).toBe('application/json');
  });

  it('replaces headers on update and removes them with {}', () => {
    const { svc } = setup();
    const hook = svc.create('u1', { url: 'https://ntfy.example/topic', events: ['run.failed'], headers: { Authorization: 'Bearer a' } });
    expect(svc.update('u1', hook.id, { headers: { Title: 'x' } }).headerNames).toEqual(['Title']);
    expect(svc.update('u1', hook.id, { headers: {} }).headerNames).toEqual([]);
    expect(svc.update('u1', hook.id, { active: false }).headerNames).toEqual([]);
  });
});
