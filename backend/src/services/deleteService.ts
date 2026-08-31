import { eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import {
  watchedMovies,
  watchedEpisodes,
  watchedSeries,
  WatchedMovieRecord,
  WatchedEpisodeRecord,
} from '@/db/schema';
import { MediaStatus } from '@shared/types/enums';
import { DeleteResult, DeletePreviewItem, DeleteMethod } from '@shared/types/media';
import { JellyfinClient } from '@/integrations/jellyfin';
import { RadarrClient } from '@/integrations/radarr';
import { SonarrClient, isStaleSonarrIdError } from '@/integrations/sonarr';
import { TmdbClient } from '@/integrations/tmdb';
import {
  getActiveMediaServer,
  getActiveRadarr,
  getActiveSonarr,
  getTmdbApiKey,
} from '@/services/settingsService';
import {
  createSonarrSeriesIndex,
  resolveSonarrEpisodes,
  resolveSonarrSeriesId,
} from '@/services/sonarrService';
import { logger } from '@/services/logger';

export async function deleteSelectedItems(
  movieIds: number[],
  episodeIds: number[]
): Promise<DeleteResult> {
  const result: DeleteResult = {
    success: true,
    deletedMovies: 0,
    deletedEpisodes: 0,
    failures: [],
  };

  logger.info(`Starting deletion: ${movieIds.length} movies, ${episodeIds.length} episodes`, {
    source: 'delete',
  });

  // Get active services
  const mediaServer = await getActiveMediaServer();
  const radarrConfig = await getActiveRadarr();
  const sonarrConfig = await getActiveSonarr();

  if (!mediaServer || mediaServer.type !== 'jellyfin') {
    result.success = false;

    result.failures.push({
      id: 0,
      type: 'movie',
      error: 'No active Jellyfin server configured',
    });

    return result;
  }

  const jellyfinClient = new JellyfinClient({
    url: mediaServer.url,
    apiKey: mediaServer.apiKey,
  });

  // Create arr clients if configured
  const radarrClient = radarrConfig
    ? new RadarrClient({ url: radarrConfig.url, apiKey: radarrConfig.apiKey })
    : null;

  const sonarrClient = sonarrConfig
    ? new SonarrClient({ url: sonarrConfig.url, apiKey: sonarrConfig.apiKey })
    : null;

  // Process Movies
  if (movieIds.length) {
    const movies = db.select().from(watchedMovies).where(inArray(watchedMovies.id, movieIds)).all();

    // Categorize by delete method using pre-resolved radarrId
    const radarrMovies: { dbMovie: WatchedMovieRecord; radarrId: number }[] = [];
    const jellyfinMovies: WatchedMovieRecord[] = [];

    for (const movie of movies) {
      // Mark as pending
      db.update(watchedMovies)
        .set({ status: MediaStatus.PENDING_DELETE })
        .where(eq(watchedMovies.id, movie.id))
        .run();

      // Use pre-resolved radarrId if available
      if (radarrClient && movie.radarrId) {
        radarrMovies.push({ dbMovie: movie, radarrId: movie.radarrId });
      } else {
        if (radarrClient && !movie.radarrId) {
          logger.debug(
            `Movie "${movie.title}" has no Radarr ID, falling back to Jellyfin deletion`,
            { source: 'delete' }
          );
        }
        jellyfinMovies.push(movie);
      }
    }

    // Delete via Radarr
    if (radarrMovies.length && radarrClient) {
      try {
        const radarrIds = radarrMovies.map((m) => m.radarrId);

        await radarrClient.deleteMovies(radarrIds);

        for (const { dbMovie } of radarrMovies) {
          db.update(watchedMovies)
            .set({
              status: MediaStatus.DELETED,
              deleteMethod: 'radarr-api',
              deletedAt: new Date().toISOString(),
            })
            .where(eq(watchedMovies.id, dbMovie.id))
            .run();

          result.deletedMovies++;
        }
      } catch (error) {
        const message = (error as Error).message;

        logger.error(`Radarr deletion failed: ${message}`, { source: 'delete' });

        for (const { dbMovie } of radarrMovies) {
          db.update(watchedMovies)
            .set({ status: MediaStatus.FAILED })
            .where(eq(watchedMovies.id, dbMovie.id))
            .run();

          result.failures.push({
            id: dbMovie.id,
            type: 'movie',
            error: message,
          });
        }
      }
    }

    // Delete via Jellyfin
    if (jellyfinMovies.length) {
      try {
        const jellyfinIds = jellyfinMovies.map((m) => m.jellyfinId);

        const { missing } = await jellyfinClient.deleteItems(jellyfinIds);

        if (missing.length) {
          logger.info(
            `${missing.length} movies were already gone from Jellyfin, clearing their entries`,
            { source: 'delete' }
          );
        }

        for (const movie of jellyfinMovies) {
          db.update(watchedMovies)
            .set({
              status: MediaStatus.DELETED,
              deleteMethod: 'jellyfin-api',
              deletedAt: new Date().toISOString(),
            })
            .where(eq(watchedMovies.id, movie.id))
            .run();

          result.deletedMovies++;
        }
      } catch (error) {
        const message = (error as Error).message;

        logger.error(`Jellyfin movie deletion failed: ${message}`, { source: 'delete' });

        for (const movie of jellyfinMovies) {
          db.update(watchedMovies)
            .set({ status: MediaStatus.FAILED })
            .where(eq(watchedMovies.id, movie.id))
            .run();

          result.failures.push({
            id: movie.id,
            type: 'movie',
            error: message,
          });
        }
      }
    }
  }

  // Process Episodes
  if (episodeIds.length) {
    const episodes = db
      .select()
      .from(watchedEpisodes)
      .where(inArray(watchedEpisodes.id, episodeIds))
      .all();

    // Cached Sonarr IDs are only a hint - Sonarr recreates them whenever a
    // series is re-added or renumbered, so confirm them against live Sonarr
    // before using them to delete anything.
    let sonarrEpisodes: SonarrEpisodeMatch[] = [];
    let jellyfinEpisodes: WatchedEpisodeRecord[] = episodes;

    if (sonarrClient) {
      try {
        ({ sonarrEpisodes, jellyfinEpisodes } = await partitionEpisodesForDeletion(
          episodes,
          sonarrClient
        ));
      } catch (error) {
        const message = (error as Error).message;

        // Sonarr is reachable-but-broken or down. Deleting files it still
        // monitors would just trigger a re-download, so report the episodes as
        // failures rather than falling back to Jellyfin.
        logger.error(`Sonarr verification failed, skipping episode deletion: ${message}`, {
          source: 'delete',
        });

        sonarrEpisodes = [];

        jellyfinEpisodes = [];

        for (const episode of episodes) {
          result.failures.push({
            id: episode.id,
            type: 'episode',
            error: message,
          });
        }
      }
    }

    // Delete via Sonarr
    if (sonarrEpisodes.length && sonarrClient) {
      try {
        // Build full episode objects for the delete method
        const episodesToDelete = sonarrEpisodes.map((e) => ({
          id: e.sonarrEpisode.id,
          episodeFileId: e.sonarrEpisode.episodeFileId,
          seriesId: 0, // Not needed for deletion
          seasonNumber: 0,
          episodeNumber: 0,
          title: '',
          hasFile: true,
          monitored: true,
        }));

        await sonarrClient.deleteEpisodes(episodesToDelete);

        for (const { dbEpisode } of sonarrEpisodes) {
          db.delete(watchedEpisodes).where(eq(watchedEpisodes.id, dbEpisode.id)).run();

          result.deletedEpisodes++;

          // Update series watched count or delete series if empty
          if (dbEpisode.seriesId) {
            await updateSeriesAfterEpisodeDelete(dbEpisode.seriesId);
          }
        }

        logger.info(`Deleted ${sonarrEpisodes.length} episodes via Sonarr`, { source: 'delete' });
      } catch (error) {
        const message = (error as Error).message;

        if (isStaleSonarrIdError(error)) {
          // Sonarr changed under us between verifying and deleting. The IDs are
          // worthless now, so drop them and let Jellyfin handle these episodes
          // rather than failing the delete outright.
          logger.warn(
            `Sonarr reported stale episode IDs during deletion, falling back to Jellyfin: ${message}`,
            { source: 'delete' }
          );

          clearCachedSonarrEpisodeIds(sonarrEpisodes.map((e) => e.dbEpisode.id));

          jellyfinEpisodes.push(...sonarrEpisodes.map((e) => e.dbEpisode));
        } else {
          logger.error(`Sonarr episode deletion failed: ${message}`, { source: 'delete' });

          // Add all to failures
          for (const { dbEpisode } of sonarrEpisodes) {
            result.failures.push({
              id: dbEpisode.id,
              type: 'episode',
              error: message,
            });
          }
        }
      }
    }

    // Delete via Jellyfin (fallback)
    if (jellyfinEpisodes.length) {
      try {
        const jellyfinIds = jellyfinEpisodes.map((e) => e.jellyfinId);

        const { missing } = await jellyfinClient.deleteItems(jellyfinIds);

        if (missing.length) {
          // Gone from Sonarr and from Jellyfin: the deletion the user asked for
          // has already happened, so clear the rows instead of stranding them.
          logger.info(
            `${missing.length} episodes were already gone from Jellyfin, clearing their entries`,
            { source: 'delete' }
          );
        }

        for (const episode of jellyfinEpisodes) {
          db.delete(watchedEpisodes).where(eq(watchedEpisodes.id, episode.id)).run();

          result.deletedEpisodes++;

          // Update series watched count or delete series if empty
          if (episode.seriesId) {
            await updateSeriesAfterEpisodeDelete(episode.seriesId);
          }
        }
      } catch (error) {
        const message = (error as Error).message;

        logger.error(`Jellyfin episode deletion failed: ${message}`, { source: 'delete' });

        for (const episode of jellyfinEpisodes) {
          result.failures.push({
            id: episode.id,
            type: 'episode',
            error: message,
          });
        }
      }
    }
  }

  result.success = !result.failures.length;

  logger.info(
    `Deletion complete: ${result.deletedMovies} movies, ${result.deletedEpisodes} episodes, ${result.failures.length} failures`,
    { source: 'delete' }
  );

  return result;
}

interface SonarrEpisodeMatch {
  dbEpisode: WatchedEpisodeRecord;
  sonarrEpisode: { id: number; episodeFileId?: number };
}

interface EpisodeDeletionPartition {
  sonarrEpisodes: SonarrEpisodeMatch[];
  jellyfinEpisodes: WatchedEpisodeRecord[];
}

/**
 * Forget cached Sonarr IDs that no longer point at anything, so the next sync
 * resolves them again instead of retrying the same dead IDs forever.
 */
function clearCachedSonarrEpisodeIds(episodeIds: number[]): void {
  if (!episodeIds.length) {
    return;
  }

  db.update(watchedEpisodes)
    .set({ sonarrEpisodeId: null, sonarrEpisodeFileId: null })
    .where(inArray(watchedEpisodes.id, episodeIds))
    .run();
}

/**
 * Split episodes into those Sonarr can delete and those that must fall back to
 * Jellyfin, verifying every cached Sonarr ID against live Sonarr on the way and
 * writing back the corrected ones.
 */
async function partitionEpisodesForDeletion(
  episodes: WatchedEpisodeRecord[],
  sonarrClient: SonarrClient
): Promise<EpisodeDeletionPartition> {
  const sonarrEpisodes: SonarrEpisodeMatch[] = [];
  const jellyfinEpisodes: WatchedEpisodeRecord[] = [];

  const tmdbApiKey = await getTmdbApiKey();

  const tmdbClient = tmdbApiKey ? new TmdbClient({ apiKey: tmdbApiKey }) : null;

  const seriesIndex = createSonarrSeriesIndex(sonarrClient);

  // Episode IDs are only meaningful per series, so verify a series at a time
  const bySeries = new Map<number, WatchedEpisodeRecord[]>();

  for (const episode of episodes) {
    if (episode.seriesId == null) {
      jellyfinEpisodes.push(episode);

      continue;
    }

    const group = bySeries.get(episode.seriesId) ?? [];

    group.push(episode);

    bySeries.set(episode.seriesId, group);
  }

  for (const [seriesId, group] of bySeries) {
    const series = db.select().from(watchedSeries).where(eq(watchedSeries.id, seriesId)).get();

    if (!series) {
      jellyfinEpisodes.push(...group);

      continue;
    }

    const seriesMatch = await resolveSonarrSeriesId(
      sonarrClient,
      tmdbClient,
      series,
      seriesIndex
    );

    if (seriesMatch.changed) {
      db.update(watchedSeries)
        .set({
          sonarrSeriesId: seriesMatch.sonarrSeriesId,
          sonarrTitleSlug: seriesMatch.sonarrTitleSlug,
        })
        .where(eq(watchedSeries.id, seriesId))
        .run();
    }

    if (!seriesMatch.sonarrSeriesId) {
      logger.warn(
        `Series "${series.title}" is not in Sonarr, deleting its episodes via Jellyfin`,
        { source: 'delete' }
      );

      clearCachedSonarrEpisodeIds(group.map((e) => e.id));

      jellyfinEpisodes.push(...group);

      continue;
    }

    const resolution = await resolveSonarrEpisodes(
      sonarrClient,
      seriesMatch.sonarrSeriesId,
      group
    );

    const byId = new Map(group.map((e) => [e.id, e]));

    for (const resolved of resolution.resolved) {
      const dbEpisode = byId.get(resolved.id);

      if (!dbEpisode) {
        continue;
      }

      if (resolved.changed) {
        logger.info(
          `Healed stale Sonarr IDs for "${series.title}" S${dbEpisode.seasonNumber}E${dbEpisode.episodeNumber}: episode ${dbEpisode.sonarrEpisodeId} -> ${resolved.sonarrEpisodeId}`,
          { source: 'delete' }
        );

        db.update(watchedEpisodes)
          .set({
            sonarrEpisodeId: resolved.sonarrEpisodeId,
            sonarrEpisodeFileId: resolved.sonarrEpisodeFileId,
          })
          .where(eq(watchedEpisodes.id, resolved.id))
          .run();
      }

      sonarrEpisodes.push({
        dbEpisode,
        sonarrEpisode: {
          id: resolved.sonarrEpisodeId,
          episodeFileId: resolved.sonarrEpisodeFileId ?? undefined,
        },
      });
    }

    if (resolution.unresolved.length) {
      logger.warn(
        `${resolution.unresolved.length} episodes of "${series.title}" no longer exist in Sonarr, falling back to Jellyfin`,
        { source: 'delete' }
      );

      clearCachedSonarrEpisodeIds(resolution.unresolved);

      for (const id of resolution.unresolved) {
        const dbEpisode = byId.get(id);

        if (dbEpisode) {
          jellyfinEpisodes.push(dbEpisode);
        }
      }
    }
  }

  return { sonarrEpisodes, jellyfinEpisodes };
}

/**
 * Update series after an episode is deleted - updates count or deletes series if empty
 */
async function updateSeriesAfterEpisodeDelete(seriesId: number): Promise<void> {
  const remainingEpisodes = db
    .select()
    .from(watchedEpisodes)
    .where(eq(watchedEpisodes.seriesId, seriesId))
    .all();

  if (!remainingEpisodes.length) {
    // Delete series when all episodes are deleted
    db.delete(watchedSeries).where(eq(watchedSeries.id, seriesId)).run();

    logger.info(`Deleted empty series ${seriesId}`, { source: 'delete' });
  } else {
    db.update(watchedSeries)
      .set({ watchedEpisodes: remainingEpisodes.length })
      .where(eq(watchedSeries.id, seriesId))
      .run();
  }
}

/**
 * Get a preview of what will be deleted and from which service
 */
export async function getDeletePreview(
  movieIds: number[],
  episodeIds: number[]
): Promise<DeletePreviewItem[]> {
  const items: DeletePreviewItem[] = [];

  // Get service configs for building URLs
  const mediaServer = await getActiveMediaServer();
  const radarrConfig = await getActiveRadarr();
  const sonarrConfig = await getActiveSonarr();

  // Process movies
  if (movieIds.length) {
    const movies = db.select().from(watchedMovies).where(inArray(watchedMovies.id, movieIds)).all();

    for (const movie of movies) {
      let deleteMethod: DeleteMethod;
      let externalUrl: string | null = null;

      if (movie.radarrId && radarrConfig && movie.tmdbId) {
        deleteMethod = 'radarr';
        // Radarr uses tmdbId in its web UI URLs, not the internal radarrId
        externalUrl = `${radarrConfig.url.replace(/\/$/, '')}/movie/${movie.tmdbId}`;
      } else {
        deleteMethod = 'jellyfin';
        if (mediaServer) {
          externalUrl = `${mediaServer.url.replace(/\/$/, '')}/web/index.html#!/details?id=${movie.jellyfinId}`;
        }
      }

      items.push({
        id: movie.id,
        type: 'movie',
        title: movie.title,
        deleteMethod,
        externalUrl,
      });
    }
  }

  // Process episodes
  if (episodeIds.length) {
    const episodes = db
      .select()
      .from(watchedEpisodes)
      .where(inArray(watchedEpisodes.id, episodeIds))
      .all();

    for (const episode of episodes) {
      let deleteMethod: DeleteMethod;
      let externalUrl: string | null = null;

      // Get series info
      const series = episode.seriesId
        ? db.select().from(watchedSeries).where(eq(watchedSeries.id, episode.seriesId)).get()
        : null;

      const seriesTitle = series?.title;

      if (
        episode.sonarrEpisodeId &&
        sonarrConfig &&
        series?.sonarrSeriesId &&
        series?.sonarrTitleSlug
      ) {
        deleteMethod = 'sonarr';
        externalUrl = `${sonarrConfig.url.replace(/\/$/, '')}/series/${series.sonarrTitleSlug}`;
      } else {
        deleteMethod = 'jellyfin';
        if (mediaServer) {
          externalUrl = `${mediaServer.url.replace(/\/$/, '')}/web/index.html#!/details?id=${episode.jellyfinId}`;
        }
      }

      const seasonEpisode = `S${String(episode.seasonNumber ?? 0).padStart(2, '0')}E${String(episode.episodeNumber ?? 0).padStart(2, '0')}`;

      items.push({
        id: episode.id,
        type: 'episode',
        title: episode.title || seasonEpisode,
        deleteMethod,
        externalUrl,
        seriesTitle,
        seasonEpisode,
      });
    }
  }

  return items;
}
