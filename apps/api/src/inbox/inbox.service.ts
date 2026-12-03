import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ShazamIngestResult, ShazamInboxInput, ShazamItem, ShazamSource, ShazamState } from '@crossfade/shared';
import { and, desc, eq, inArray, isNull, max } from 'drizzle-orm';
import { newId } from '../common/ids.js';
import { DB, type Db } from '../db/db.js';
import { playlistEntries, playlists, settings, shazamItems } from '../db/schema.js';
import { TracksService } from '../library/tracks.service.js';
import { artistKey, parseTitle } from '../matching/normalize.js';

type Row = typeof shazamItems.$inferSelect;

/** The same song from both feeds within this window is one listen, not two. */
export const MERGE_WINDOW_MS = 10 * 60_000;
export const SHAZAMED_NAME = 'Shazamed';

/**
 * Shazam inbox: songs heard on a phone, watch or Mac. One row per song per user; hearing it again
 * bumps the count. New songs wait in Review unless they are already liked. Approving adds the song
 * to the user's Shazamed playlist; dismissing is remembered.
 */
@Injectable()
export class InboxService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tracks: TracksService,
  ) {}

  /** Shazam key, else ISRC, else the normalised primary artist and title. */
  static dedupeKey(input: Pick<ShazamInboxInput, 'shazamKey' | 'isrc' | 'title' | 'artist'>): string {
    if (input.shazamKey) return `sk:${input.shazamKey}`;
    if (input.isrc) return `isrc:${input.isrc}`;
    return `ta:${artistKey([input.artist])}|${parseTitle(input.title, [input.artist]).key}`;
  }

  ingest(userId: string, input: ShazamInboxInput, now = Date.now()): ShazamIngestResult {
    const key = InboxService.dedupeKey(input);
    const heardAt = Date.parse(input.heardAt);
    const source = input.source as ShazamSource;
    const existing = this.db
      .select()
      .from(shazamItems)
      .where(and(eq(shazamItems.userId, userId), eq(shazamItems.dedupeKey, key)))
      .get();

    if (existing) {
      const sources = new Set(existing.sources);
      const nearest = Math.min(Math.abs(heardAt - existing.lastHeardAt), Math.abs(heardAt - existing.firstHeardAt));
      // A retry of the same report changes nothing.
      const duplicate = sources.has(source) && existing.lastSource === source && nearest < 1000;
      // The other feed reporting the same Shazam: fill in what it knows, but it's one listen.
      const merged = !duplicate && nearest <= MERGE_WINDOW_MS && existing.lastSource !== source;
      sources.add(source);
      const fill = {
        album: existing.album ?? input.album ?? null,
        isrc: existing.isrc ?? input.isrc ?? null,
        appleMusicId: existing.appleMusicId ?? input.appleMusicId ?? null,
        appleMusicUrl: existing.appleMusicUrl ?? input.appleMusicUrl ?? null,
        shazamKey: existing.shazamKey ?? input.shazamKey ?? null,
        shazamUrl: existing.shazamUrl ?? input.shazamUrl ?? null,
      };
      if (!duplicate) {
        this.db
          .update(shazamItems)
          .set({
            ...fill,
            sources: [...sources],
            lastSource: source,
            count: merged ? existing.count : existing.count + 1,
            firstHeardAt: Math.min(existing.firstHeardAt, heardAt),
            lastHeardAt: Math.max(existing.lastHeardAt, heardAt),
            updatedAt: now,
          })
          .where(eq(shazamItems.id, existing.id))
          .run();
      }
      return { id: existing.id, outcome: duplicate ? 'duplicate' : merged ? 'merged' : 'repeat', state: existing.state };
    }

    const liked = this.likedTrack(userId, { title: input.title, artists: [input.artist], isrc: input.isrc ?? null });
    const state: ShazamState = liked ? 'in_liked' : 'pending';
    const id = newId('sz');
    this.db
      .insert(shazamItems)
      .values({
        id,
        userId,
        dedupeKey: key,
        title: input.title,
        artist: input.artist,
        album: input.album ?? null,
        isrc: input.isrc ?? null,
        appleMusicId: input.appleMusicId ?? null,
        appleMusicUrl: input.appleMusicUrl ?? null,
        shazamKey: input.shazamKey ?? null,
        shazamUrl: input.shazamUrl ?? null,
        firstHeardAt: heardAt,
        lastHeardAt: heardAt,
        lastSource: source,
        sources: [source],
        count: 1,
        state,
        tag: input.tag ?? null,
        trackId: liked,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { id, outcome: 'created', state };
  }

  list(userId: string, states: ShazamState[] = ['pending']): ShazamItem[] {
    return this.db
      .select()
      .from(shazamItems)
      .where(and(eq(shazamItems.userId, userId), inArray(shazamItems.state, states)))
      .orderBy(desc(shazamItems.lastHeardAt))
      .all()
      .map(toDto);
  }

  pendingCount(userId: string): number {
    return this.list(userId).length;
  }

  /** Adds the song to the user's Shazamed playlist (made on first use). */
  approve(userId: string, id: string): ShazamItem {
    const row = this.get(userId, id);
    if (row.state === 'approved') return toDto(row);
    const trackId =
      row.trackId ??
      this.tracks.findOrCreate({
        id: row.shazamKey ? `shazam:${row.shazamKey}` : row.id,
        title: row.title,
        artists: [row.artist],
        album: row.album,
        durationMs: null,
        isrc: row.isrc,
        url: row.shazamUrl ?? row.appleMusicUrl,
      });
    const playlistId = this.shazamedPlaylist(userId);
    this.db.transaction((tx) => {
      const entry = tx
        .select()
        .from(playlistEntries)
        .where(and(eq(playlistEntries.playlistId, playlistId), eq(playlistEntries.trackId, trackId)))
        .get();
      if (!entry || entry.removedAt) {
        const position =
          (tx.select({ m: max(playlistEntries.position) }).from(playlistEntries).where(eq(playlistEntries.playlistId, playlistId)).get()?.m ?? 0) + 1;
        if (entry) {
          tx.update(playlistEntries).set({ removedAt: null, removedReason: null, duplicateOfEntryId: null, position }).where(eq(playlistEntries.id, entry.id)).run();
        } else {
          tx.insert(playlistEntries)
            .values({ id: newId('en'), playlistId, trackId, position, addedAt: Date.now(), addedFrom: 'shazam' })
            .run();
        }
        tx.update(playlists).set({ updatedAt: Date.now() }).where(eq(playlists.id, playlistId)).run();
      }
      tx.update(shazamItems).set({ state: 'approved', trackId, updatedAt: Date.now() }).where(eq(shazamItems.id, id)).run();
    });
    return toDto(this.get(userId, id));
  }

  /** Kept out for good: hearing it again only bumps the count. */
  dismiss(userId: string, id: string): ShazamItem {
    this.get(userId, id);
    this.db.update(shazamItems).set({ state: 'dismissed', updatedAt: Date.now() }).where(eq(shazamItems.id, id)).run();
    return toDto(this.get(userId, id));
  }

  /** Dismisses every pending item with a tag (e.g. a history backfill). Returns how many. */
  dismissTagged(userId: string, tag: string): number {
    const rows = this.db
      .select({ id: shazamItems.id })
      .from(shazamItems)
      .where(and(eq(shazamItems.userId, userId), eq(shazamItems.state, 'pending'), eq(shazamItems.tag, tag)))
      .all();
    if (rows.length) {
      this.db.update(shazamItems).set({ state: 'dismissed', updatedAt: Date.now() }).where(inArray(shazamItems.id, rows.map((r) => r.id))).run();
    }
    return rows.length;
  }

  /** The id of the user's Shazamed playlist, creating it (no links, sync off) when missing. */
  shazamedPlaylist(userId: string): string {
    const key = `inbox.shazamed.${userId}`;
    const stored = this.db.select().from(settings).where(eq(settings.key, key)).get()?.value as { playlistId?: string } | undefined;
    if (stored?.playlistId && this.db.select({ id: playlists.id }).from(playlists).where(eq(playlists.id, stored.playlistId)).get()) {
      return stored.playlistId;
    }
    const id = newId('pl');
    const now = Date.now();
    this.db
      .insert(playlists)
      .values({ id, userId, name: SHAZAMED_NAME, description: 'Songs you Shazamed and approved', kind: 'playlist', syncEnabled: false, createdAt: now, updatedAt: now })
      .run();
    this.db
      .insert(settings)
      .values({ key, value: { playlistId: id } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { playlistId: id } } })
      .run();
    return id;
  }

  /** Canonical track id when the song is already active in one of the user's liked lists. */
  private likedTrack(userId: string, song: { title: string; artists: string[]; isrc: string | null }): string | null {
    const trackId = this.tracks.find(song);
    if (!trackId) return null;
    const hit = this.db
      .select({ id: playlistEntries.id })
      .from(playlistEntries)
      .innerJoin(playlists, eq(playlistEntries.playlistId, playlists.id))
      .where(
        and(
          eq(playlists.userId, userId),
          eq(playlists.kind, 'liked'),
          eq(playlistEntries.trackId, trackId),
          isNull(playlistEntries.removedAt),
        ),
      )
      .get();
    return hit ? trackId : null;
  }

  private get(userId: string, id: string): Row {
    const row = this.db.select().from(shazamItems).where(and(eq(shazamItems.id, id), eq(shazamItems.userId, userId))).get();
    if (!row) throw new NotFoundException('Inbox item not found');
    return row;
  }
}

function toDto(r: Row): ShazamItem {
  return {
    id: r.id,
    title: r.title,
    artist: r.artist,
    album: r.album,
    isrc: r.isrc,
    appleMusicId: r.appleMusicId,
    appleMusicUrl: r.appleMusicUrl,
    shazamKey: r.shazamKey,
    shazamUrl: r.shazamUrl,
    firstHeardAt: r.firstHeardAt,
    lastHeardAt: r.lastHeardAt,
    sources: r.sources as ShazamSource[],
    count: r.count,
    state: r.state,
    tag: r.tag,
  };
}
