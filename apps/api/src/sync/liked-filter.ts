import type { RemoteTrack } from '../providers/provider.types.js';

/** Longer than this, a liked item is a mix, a concert or a podcast, not a song. */
export const HOLD_LONGER_THAN_MS = 12 * 60 * 1000;

/**
 * Should a newly liked item wait in Review instead of joining the canonical list?
 * Songs and official music videos go straight in. User uploads (covers, live clips, edits), YouTube's
 * non-music audio and anything over 12 minutes are held, so likes of talks, ambience and long mixes
 * don't turn into download requests downstream. Returns why, or null to let it through.
 */
export function holdReason(track: Pick<RemoteTrack, 'kind' | 'durationMs'>): string | null {
  if (track.kind === 'non_music') return 'not music (YouTube calls it a non-music track)';
  if (track.kind === 'user_video') return 'a user upload, not an official release';
  if (track.durationMs != null && track.durationMs > HOLD_LONGER_THAN_MS) {
    return `${Math.round(track.durationMs / 60000)} minutes long, more like a mix or a talk than a song`;
  }
  return null;
}
