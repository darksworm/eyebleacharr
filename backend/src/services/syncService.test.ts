import { describe, it, expect, vi } from 'vitest';
import { selectMoviesToPrune, selectRowsToPrune } from './syncService';
import { MediaStatus } from '@shared/types/enums';

// Mock the logger to suppress output during tests
vi.mock('@/services/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// The pure planning logic needs no database
vi.mock('@/db', () => ({ db: {} }));

describe('selectRowsToPrune', () => {
  it('should prune nothing when there are no stored rows', () => {
    const result = selectRowsToPrune(new Set(['a']), []);

    expect(result).toEqual({ ids: [], skipped: false });
  });

  it('should prune nothing when every stored row is still live', () => {
    const result = selectRowsToPrune(new Set(['a', 'b']), ['a', 'b']);

    expect(result).toEqual({ ids: [], skipped: false });
  });

  it('should prune stored rows the media server no longer has', () => {
    // The orphan case: media deleted from disk and rescanned out of Jellyfin
    const result = selectRowsToPrune(new Set(['a', 'c']), ['a', 'b', 'c', 'd']);

    expect(result).toEqual({ ids: ['b', 'd'], skipped: false });
  });

  it('should refuse to prune when the media server reported nothing at all', () => {
    // An empty-but-successful response would otherwise wipe every tracked row
    const result = selectRowsToPrune(new Set(), ['a', 'b']);

    expect(result).toEqual({ ids: [], skipped: true });
  });

  it('should not report a skip when there is nothing to protect', () => {
    const result = selectRowsToPrune(new Set(), []);

    expect(result).toEqual({ ids: [], skipped: false });
  });
});

describe('selectMoviesToPrune', () => {
  it('should keep movies deleted through the app as deletion history', () => {
    // A movie we deleted is gone from Jellyfin by design, but its row is
    // retained so the deletion still shows up under the "deleted" filter.
    const result = selectMoviesToPrune(new Set(['live']), [
      { jellyfinId: 'live', status: MediaStatus.WATCHED },
      { jellyfinId: 'deleted-by-us', status: MediaStatus.DELETED },
    ]);

    expect(result).toEqual({ ids: [], skipped: false });
  });

  it('should prune a vanished movie that was never deleted through the app', () => {
    const result = selectMoviesToPrune(new Set(['live']), [
      { jellyfinId: 'live', status: MediaStatus.WATCHED },
      { jellyfinId: 'vanished', status: MediaStatus.WATCHED },
    ]);

    expect(result).toEqual({ ids: ['vanished'], skipped: false });
  });

  it('should prune a vanished movie whose deletion previously failed', () => {
    // The orphan case: the delete failed, then the media disappeared anyway
    const result = selectMoviesToPrune(new Set(['live']), [
      { jellyfinId: 'live', status: MediaStatus.WATCHED },
      { jellyfinId: 'orphan', status: MediaStatus.FAILED },
    ]);

    expect(result).toEqual({ ids: ['orphan'], skipped: false });
  });
});
