import { z } from 'zod';
import { PROVIDERS } from './providers.js';
import { WEBHOOK_EVENTS } from './types.js';

export const providerIdSchema = z.enum(PROVIDERS);

const username = z
  .string()
  .trim()
  .min(2, 'At least 2 characters')
  .max(40)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Letters, numbers, dot, dash and underscore only');
const password = z.string().min(8, 'At least 8 characters').max(200);

export const setupSchema = z.object({
  username,
  displayName: z.string().trim().min(1).max(60).optional(),
  password,
});
export type SetupInput = z.infer<typeof setupSchema>;

export const loginSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const createUserSchema = z.object({
  username,
  displayName: z.string().trim().min(1).max(60).optional(),
  password,
  role: z.enum(['admin', 'member']).default('member'),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateMeSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  currentPassword: z.string().optional(),
  newPassword: password.optional(),
});
export type UpdateMeInput = z.infer<typeof updateMeSchema>;

export const providerConfigSchema = z.record(z.string(), z.string().max(10_000));
export type ProviderConfigInput = z.infer<typeof providerConfigSchema>;

export const oauthCompleteSchema = z.object({
  /** Full URL the provider redirected to (paste-back flow) or the raw code. */
  url: z.string().trim().min(1),
});

export const ytmusicConnectSchema = z.object({
  cookie: z.string().trim().min(20, 'Paste the full Cookie header value'),
});

export const appleConnectSchema = z.object({
  musicUserToken: z.string().trim().min(20),
});

export const appleWebConnectSchema = z.object({
  mediaUserToken: z.string().trim().min(20, 'Paste the media-user-token cookie value'),
});

export const linkTargetSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('existing'),
    connectionId: z.string(),
    providerPlaylistId: z.string(),
    direction: z.enum(['both', 'pull', 'push']).default('both'),
  }),
  z.object({
    mode: z.literal('create'),
    connectionId: z.string(),
    name: z.string().trim().min(1).max(100).optional(),
    direction: z.enum(['both', 'push']).default('both'),
  }),
]);
export type LinkTargetInput = z.infer<typeof linkTargetSchema>;

export const createPlaylistSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).optional(),
  kind: z.enum(['playlist', 'liked']).default('playlist'),
  links: z.array(linkTargetSchema).max(10).default([]),
  syncNow: z.boolean().default(true),
  /** Make the first sync a dry run, so nothing is written until the user has seen it. */
  preview: z.boolean().default(false),
});
export type CreatePlaylistInput = z.infer<typeof createPlaylistSchema>;

export const updatePlaylistSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(300).nullable().optional(),
  syncEnabled: z.boolean().optional(),
  scheduleMinutes: z.number().int().min(5).max(10_080).nullable().optional(),
  dedupeMode: z.enum(['strict', 'loose']).optional(),
  guardPercent: z.number().int().min(1).max(100).optional(),
});
export type UpdatePlaylistInput = z.infer<typeof updatePlaylistSchema>;

export const updateLinkSchema = z.object({
  direction: z.enum(['both', 'pull', 'push', 'frozen']),
});

export const syncRequestSchema = z.object({
  dryRun: z.boolean().default(false),
  /** Bypass the mass-deletion guard for this one run. */
  overrideGuard: z.boolean().default(false),
});
export type SyncRequestInput = z.infer<typeof syncRequestSchema>;

export const resolveReviewSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept'), providerTrackId: z.string().min(1) }),
  z.object({ action: z.literal('url'), url: z.string().trim().min(1) }),
  z.object({ action: z.literal('ignore') }),
  z.object({ action: z.literal('done') }),
]);
export type ResolveReviewInput = z.infer<typeof resolveReviewSchema>;

export const restoreEntrySchema = z.object({
  entryId: z.string(),
});

export const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(60),
  scopes: z
    .array(z.enum(['read', 'write', 'inbox']))
    .min(1)
    .default(['read'])
    .refine((s) => !s.includes('inbox') || s.length === 1, 'An inbox key can only post to the inbox'),
});
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

/**
 * Extra request headers for a webhook, e.g. `Authorization: Bearer …` for an ntfy topic.
 * Values are secrets: stored encrypted, never returned. Crossfade's own headers can't be overridden.
 */
export const RESERVED_WEBHOOK_HEADERS = ['content-type', 'content-length', 'host', 'user-agent', 'x-crossfade-event', 'x-crossfade-delivery', 'x-crossfade-signature'];
export const webhookHeadersSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'Header names use letters, digits and dashes'),
    z.string().max(1024).regex(/^[^\r\n\0]*$/, 'Header values must be one line'),
  )
  .refine((h) => Object.keys(h).length <= 8, 'At most 8 headers')
  .refine((h) => Object.keys(h).every((k) => !RESERVED_WEBHOOK_HEADERS.includes(k.toLowerCase())), 'That header is set by Crossfade');

export const createWebhookSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
  headers: webhookHeadersSchema.optional(),
});
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;

export const updateWebhookSchema = z.object({
  url: z.url({ protocol: /^https?$/ }).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional(),
  /** Replaces all extra headers; `{}` removes them. */
  headers: webhookHeadersSchema.optional(),
  active: z.boolean().optional(),
});
export type UpdateWebhookInput = z.infer<typeof updateWebhookSchema>;

export const instanceSettingsSchema = z.object({
  defaultScheduleMinutes: z.number().int().min(5).max(10_080).optional(),
  guardPercent: z.number().int().min(1).max(100).optional(),
  autoAcceptScore: z.number().min(0.5).max(1).optional(),
  reviewScore: z.number().min(0.3).max(1).optional(),
  dedupeMode: z.enum(['strict', 'loose']).optional(),
  searchBudget: z.number().int().min(0).max(2000).optional(),
});
export type InstanceSettingsInput = z.infer<typeof instanceSettingsSchema>;

export const runsQuerySchema = z.object({
  playlistId: z.string().optional(),
  status: z.enum(['queued', 'running', 'success', 'partial', 'failed', 'guarded']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

// ---------------------------------------------------------------------------
// Shazam inbox. Everything here comes from phones, a watch or a Mac history file:
// untrusted, so strict (unknown fields rejected), short, and stripped of control characters.

/** Body size limit for one inbox item, in bytes of JSON. */
export const SHAZAM_INBOX_MAX_BYTES = 4096;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g;
const text = (max: number) =>
  z
    .string()
    .transform((s) => s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1).max(max));
const optionalText = (max: number) => text(max).nullish();
const httpsUrl = (hostname: RegExp) => z.url({ protocol: /^https$/, hostname }).max(500).nullish();

/** Shortcuts sends an empty string for a missing value: treat it as absent. */
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

export const shazamInboxSchema = z.preprocess(
  (v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, blankToUndefined(x)]))
      : v,
  z
  .object({
    title: text(200),
    artist: text(200),
    album: optionalText(200),
    isrc: z
      .string()
      .transform((s) => s.trim().toUpperCase().replace(/-/g, ''))
      .pipe(z.string().regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/))
      .nullish(),
    appleMusicId: z.string().regex(/^\d{1,20}$/).nullish(),
    appleMusicUrl: httpsUrl(/^(.+\.)?music\.apple\.com$/),
    shazamKey: z.string().regex(/^\d{1,20}$/).nullish(),
    shazamUrl: httpsUrl(/^(.+\.)?shazam\.com$/),
    /** When it was heard, ISO 8601 with a zone (UTC preferred). */
    heardAt: z.iso.datetime({ offset: true }),
    source: z.enum(['shortcut', 'mac-history']),
    tag: z.enum(['backlog']).nullish(),
  })
  .strict()
  .refine((v) => Date.parse(v.heardAt) <= Date.now() + 5 * 60_000, { message: 'heardAt is in the future', path: ['heardAt'] })
  .refine((v) => Date.parse(v.heardAt) >= Date.UTC(2008, 0, 1), { message: 'heardAt is too old', path: ['heardAt'] })
  // The Shortcut knows the Shazam link, the Mac history the bare key: derive one from the other so both feeds dedupe.
  .transform((v) => {
    const fromUrl = v.shazamUrl?.match(/\/track\/(\d{1,20})(?:[/?#]|$)/)?.[1];
    return { ...v, shazamKey: v.shazamKey ?? fromUrl ?? null };
  }),
);
export type ShazamInboxInput = z.infer<typeof shazamInboxSchema>;
