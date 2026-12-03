import { describe, expect, it } from 'vitest';
import { kindOf } from '../providers/ytmusic/ytmusic.client.js';
import { holdReason } from './liked-filter.js';

/** The shape youtubei.js gives a liked item: the video type sits on the first column's watch endpoint. */
const item = (musicVideoType?: string, itemType = 'song') => ({
  item_type: itemType,
  flex_columns: [{ title: { runs: [{ endpoint: { payload: { watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType } } } } }] } }],
});

describe('kindOf (YouTube Music)', () => {
  it('reads the music video type', () => {
    expect(kindOf(item('MUSIC_VIDEO_TYPE_ATV'))).toBe('song');
    expect(kindOf(item('MUSIC_VIDEO_TYPE_OMV', 'video'))).toBe('official_video');
    expect(kindOf(item('MUSIC_VIDEO_TYPE_UGC', 'video'))).toBe('user_video');
  });
  it('marks non-music tracks', () => {
    expect(kindOf({ item_type: 'non_music_track', flex_columns: [] })).toBe('non_music');
  });
  it('falls back to the item type, then to unknown', () => {
    expect(kindOf({ item_type: 'song' })).toBe('song');
    expect(kindOf({ item_type: 'endpoint' })).toBeUndefined();
  });
});

describe('holdReason', () => {
  const min = 60_000;
  it('lets songs and official videos through', () => {
    expect(holdReason({ kind: 'song', durationMs: 4 * min })).toBeNull();
    expect(holdReason({ kind: 'official_video', durationMs: 5 * min })).toBeNull();
    expect(holdReason({ kind: undefined, durationMs: null })).toBeNull();
  });
  it('holds uploads and non-music audio', () => {
    expect(holdReason({ kind: 'user_video', durationMs: 3 * min })).toMatch(/upload/);
    expect(holdReason({ kind: 'non_music', durationMs: 3 * min })).toMatch(/not music/);
  });
  it('holds anything over 12 minutes, whatever its kind', () => {
    expect(holdReason({ kind: 'song', durationMs: 12 * min })).toBeNull();
    expect(holdReason({ kind: 'song', durationMs: 12 * min + 1000 })).toMatch(/12 minutes/);
    expect(holdReason({ kind: 'official_video', durationMs: 61 * min })).toMatch(/61 minutes/);
  });
});
