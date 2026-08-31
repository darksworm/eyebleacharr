import { describe, it, expect, vi, Mock } from 'vitest';
import {
  createSonarrSeriesIndex,
  resolveSonarrEpisodes,
  resolveSonarrSeriesId,
} from './sonarrService';
import { SonarrClient } from '@/integrations/sonarr';

// Mock the logger to suppress output during tests
vi.mock('@/services/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('resolveSonarrEpisodes', () => {
  const asClient = (getEpisodes: Mock): SonarrClient =>
    ({ getEpisodes }) as unknown as SonarrClient;

  it('should not call Sonarr when there are no episodes to resolve', async () => {
    const getEpisodes = vi.fn();

    const result = await resolveSonarrEpisodes(asClient(getEpisodes), 42, []);

    expect(getEpisodes).not.toHaveBeenCalled();

    expect(result).toEqual({ resolved: [], unresolved: [] });
  });

  it('should keep the cached ID when it still matches live Sonarr state', async () => {
    const getEpisodes = vi.fn().mockResolvedValue([
      { id: 500, seasonNumber: 1, episodeNumber: 1, episodeFileId: 900 },
    ]);

    const result = await resolveSonarrEpisodes(asClient(getEpisodes), 42, [
      { id: 1, seasonNumber: 1, episodeNumber: 1, sonarrEpisodeId: 500, sonarrEpisodeFileId: 900 },
    ]);

    expect(getEpisodes).toHaveBeenCalledWith(42);

    expect(result).toEqual({
      resolved: [{ id: 1, sonarrEpisodeId: 500, sonarrEpisodeFileId: 900, changed: false }],
      unresolved: [],
    });
  });

  it('should re-match by season and episode number when the cached ID is stale', async () => {
    // Sonarr recreated the series, so every episode row has a new ID
    const getEpisodes = vi.fn().mockResolvedValue([
      { id: 700, seasonNumber: 1, episodeNumber: 1, episodeFileId: 950 },
    ]);

    const result = await resolveSonarrEpisodes(asClient(getEpisodes), 42, [
      { id: 1, seasonNumber: 1, episodeNumber: 1, sonarrEpisodeId: 500, sonarrEpisodeFileId: 900 },
    ]);

    expect(result).toEqual({
      resolved: [{ id: 1, sonarrEpisodeId: 700, sonarrEpisodeFileId: 950, changed: true }],
      unresolved: [],
    });
  });

  it('should report an episode that no longer exists in Sonarr as unresolved', async () => {
    const getEpisodes = vi.fn().mockResolvedValue([
      { id: 500, seasonNumber: 1, episodeNumber: 1, episodeFileId: 900 },
    ]);

    const result = await resolveSonarrEpisodes(asClient(getEpisodes), 42, [
      { id: 7, seasonNumber: 9, episodeNumber: 9, sonarrEpisodeId: 501, sonarrEpisodeFileId: 901 },
    ]);

    expect(result).toEqual({ resolved: [], unresolved: [7] });
  });

  it('should treat an unreachable Sonarr as an error rather than as missing episodes', async () => {
    // Falling back to Jellyfin here would delete files Sonarr still monitors,
    // and Sonarr would immediately re-download them.
    const getEpisodes = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));

    await expect(
      resolveSonarrEpisodes(asClient(getEpisodes), 42, [
        { id: 1, seasonNumber: 1, episodeNumber: 1, sonarrEpisodeId: 500, sonarrEpisodeFileId: 900 },
      ])
    ).rejects.toThrow('connect ECONNREFUSED');
  });
});

describe('resolveSonarrSeriesId', () => {
  const series = {
    title: 'Foundation',
    year: 2021,
    tmdbId: 95403,
    tvdbId: 366924,
    imdbId: 'tt12759810',
  };

  it('should keep the cached series ID when the series still exists in Sonarr', async () => {
    const getSeries = vi.fn().mockResolvedValue([{ id: 42, title: 'Foundation', titleSlug: 'foundation' }]);

    const findSeriesByTmdbId = vi.fn();

    const client = { getSeries, findSeriesByTmdbId } as unknown as SonarrClient;

    const result = await resolveSonarrSeriesId(client, null, { ...series, sonarrSeriesId: 42 });

    expect(result).toEqual({
      sonarrSeriesId: 42,
      sonarrTitleSlug: 'foundation',
      matchMethod: 'cached',
      changed: false,
    });

    // The cached ID was good, so no rematching strategies should run
    expect(findSeriesByTmdbId).not.toHaveBeenCalled();
  });

  it('should re-match the series when the cached ID no longer exists in Sonarr', async () => {
    // The series was removed and re-added, so Sonarr gave it a new ID
    const getSeries = vi.fn().mockResolvedValue([{ id: 77, title: 'Foundation', titleSlug: 'foundation' }]);

    const findSeriesByTmdbId = vi
      .fn()
      .mockResolvedValue({ id: 77, title: 'Foundation', titleSlug: 'foundation' });

    const client = { getSeries, findSeriesByTmdbId } as unknown as SonarrClient;

    const result = await resolveSonarrSeriesId(client, null, { ...series, sonarrSeriesId: 42 });

    expect(result).toEqual({
      sonarrSeriesId: 77,
      sonarrTitleSlug: 'foundation',
      matchMethod: 'tmdb',
      changed: true,
    });
  });

  it('should report no match when the series is gone from Sonarr entirely', async () => {
    const getSeries = vi.fn().mockResolvedValue([]);

    const client = {
      getSeries,
      findSeriesByTmdbId: vi.fn().mockResolvedValue(null),
      findSeriesByTvdbId: vi.fn().mockResolvedValue(null),
      findSeriesByImdbId: vi.fn().mockResolvedValue(null),
      findSeriesByTitle: vi.fn().mockResolvedValue(null),
    } as unknown as SonarrClient;

    const result = await resolveSonarrSeriesId(client, null, { ...series, sonarrSeriesId: 42 });

    expect(result.sonarrSeriesId).toBeNull();

    expect(result.changed).toBe(true);
  });

  it('should fetch the series list once when a shared index is reused', async () => {
    // Sync verifies every series in a loop; refetching the whole list each time
    // would be one full Sonarr fetch per series.
    const getSeries = vi
      .fn()
      .mockResolvedValue([{ id: 42, title: 'Foundation', titleSlug: 'foundation' }]);

    const client = { getSeries } as unknown as SonarrClient;

    const index = createSonarrSeriesIndex(client);

    await resolveSonarrSeriesId(client, null, { ...series, sonarrSeriesId: 42 }, index);
    await resolveSonarrSeriesId(client, null, { ...series, sonarrSeriesId: 42 }, index);

    expect(getSeries).toHaveBeenCalledTimes(1);
  });
});
