import { Body, Controller, Get, HttpCode, HttpException, Param, Post, Query, Req } from '@nestjs/common';
import { SHAZAM_INBOX_MAX_BYTES, type ShazamInboxInput, shazamInboxSchema, type ShazamState } from '@crossfade/shared';
import type { Request } from 'express';
import { z } from 'zod';
import type { AuthContext } from '../auth/auth.types.js';
import { CurrentUser, InboxRoute } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { InboxService } from './inbox.service.js';

/** Token bucket per API key (or user, for sessions): 60 at once, then one a second. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly capacity = 60,
    private readonly perSecond = 1,
  ) {}

  /** Seconds to wait, or 0 when the request may go ahead. */
  take(id: string, now = Date.now()): number {
    const b = this.buckets.get(id) ?? { tokens: this.capacity, at: now };
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    this.buckets.set(id, b);
    if (b.tokens < 1) return Math.ceil((1 - b.tokens) / this.perSecond);
    b.tokens -= 1;
    return 0;
  }
}

const STATES = ['pending', 'approved', 'dismissed', 'in_liked'] as const;

@Controller('v1/inbox/shazam')
export class InboxController {
  private readonly limiter = new RateLimiter();

  constructor(private readonly inbox: InboxService) {}

  /** For the Shortcut and the Mac history reader: an `inbox` key posts one Shazam. */
  @Post()
  @InboxRoute()
  @HttpCode(202)
  ingest(@CurrentUser() me: AuthContext, @Req() req: Request, @Body() raw: unknown) {
    const wait = this.limiter.take(me.keyId ?? `user:${me.userId}`);
    if (wait) throw new HttpException({ statusCode: 429, message: `Too many requests; retry in ${wait} s` }, 429);
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > SHAZAM_INBOX_MAX_BYTES || JSON.stringify(raw ?? null).length > SHAZAM_INBOX_MAX_BYTES) {
      throw new HttpException({ statusCode: 413, message: `Body over ${SHAZAM_INBOX_MAX_BYTES} bytes` }, 413);
    }
    const input: ShazamInboxInput = new ZodPipe(shazamInboxSchema).transform(raw);
    return this.inbox.ingest(me.userId, input);
  }

  @Get()
  list(@CurrentUser() me: AuthContext, @Query('state') state?: string) {
    const states = (state ?? 'pending').split(',').filter((s): s is ShazamState => (STATES as readonly string[]).includes(s));
    return this.inbox.list(me.userId, states.length ? states : ['pending']);
  }

  @Post(':id/approve')
  approve(@CurrentUser() me: AuthContext, @Param('id') id: string) {
    return this.inbox.approve(me.userId, id);
  }

  @Post(':id/dismiss')
  dismiss(@CurrentUser() me: AuthContext, @Param('id') id: string) {
    return this.inbox.dismiss(me.userId, id);
  }

  /** Dismiss a whole backfill at once. */
  @Post('dismiss-tagged')
  dismissTagged(@CurrentUser() me: AuthContext, @Body(new ZodPipe(z.object({ tag: z.enum(['backlog']) }))) body: { tag: string }) {
    return { dismissed: this.inbox.dismissTagged(me.userId, body.tag) };
  }
}
