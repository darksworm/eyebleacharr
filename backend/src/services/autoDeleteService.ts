/**
 * Auto-Delete Service
 *
 * Deletes watched media once it has been watched for longer than a configured
 * number of days, unless it has been marked as protected.
 */

import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { watchedMovies, watchedEpisodes, watchedSeries } from '@/db/schema';
import { MediaStatus } from '@shared/types/enums';
import { deleteSelectedItems } from '@/services/deleteService';
import { getAppSetting, setAppSetting } from '@/services/settingsService';
import { logger } from '@/services/logger';

export interface AutoDeleteConfig {
  enabled: boolean;
  afterDays: number;
}

export const AUTO_DELETE_SETTING_KEY = 'autoDelete';

export const DEFAULT_AUTO_DELETE_CONFIG: AutoDeleteConfig = { enabled: false, afterDays: 30 };

/**
 * Read a stored auto-delete setting defensively.
 *
 * Auto-delete runs unattended and destroys files, so anything malformed is
 * treated as "not configured" rather than guessed at - in particular a missing
 * or zero retention window must never be read as "delete everything now".
 */
export function normalizeAutoDeleteConfig(raw: unknown): AutoDeleteConfig {
  if (!raw || typeof raw !== 'object') {
    return DEFAULT_AUTO_DELETE_CONFIG;
  }

  const { enabled, afterDays } = raw as { enabled?: unknown; afterDays?: unknown };

  if (typeof afterDays !== 'number' || !Number.isInteger(afterDays) || afterDays < 1) {
    return DEFAULT_AUTO_DELETE_CONFIG;
  }

  return { enabled: enabled === true, afterDays };
}

export interface AutoDeleteCandidate {
  id: number;
  lastWatchedAt: string | null;
  isProtected: boolean;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function selectExpired(
  candidates: AutoDeleteCandidate[],
  afterDays: number,
  now: Date
): number[] {
  const cutoff = now.getTime() - afterDays * MS_PER_DAY;

  return candidates
    .filter((c) => !c.isProtected)
    .filter((c) => Date.parse(c.lastWatchedAt ?? '') <= cutoff)
    .map((c) => c.id);
}

// Running an auto-delete pass

export interface AutoDeleteRun {
  ran: boolean;
  deletedMovies: number;
  deletedEpisodes: number;
  failures: number;
}

export async function getAutoDeleteConfig(): Promise<AutoDeleteConfig> {
  return normalizeAutoDeleteConfig(await getAppSetting(AUTO_DELETE_SETTING_KEY));
}

/**
 * Store an auto-delete configuration, rejecting one that asks to be enabled
 * without a usable retention window rather than quietly disabling it.
 */
export async function setAutoDeleteConfig(raw: unknown): Promise<AutoDeleteConfig> {
  const normalized = normalizeAutoDeleteConfig(raw);

  const requested = raw as { enabled?: unknown } | null;

  if (requested?.enabled === true && !normalized.enabled) {
    throw new Error('Auto-delete needs a retention window of at least 1 whole day');
  }

  await setAppSetting(AUTO_DELETE_SETTING_KEY, normalized);

  return normalized;
}

/**
 * Delete everything watched longer ago than the configured window.
 *
 * Protected movies are skipped, as are all episodes of a protected series.
 */
export async function runAutoDelete(): Promise<AutoDeleteRun> {
  const idle: AutoDeleteRun = { ran: false, deletedMovies: 0, deletedEpisodes: 0, failures: 0 };

  const config = await getAutoDeleteConfig();

  if (!config.enabled) {
    return idle;
  }

  const now = new Date();

  const movies = db
    .select()
    .from(watchedMovies)
    .where(eq(watchedMovies.status, MediaStatus.WATCHED))
    .all();

  const expiredMovies = selectExpired(
    movies.map((movie) => ({
      id: movie.id,
      lastWatchedAt: movie.lastWatchedAt,
      isProtected: movie.autoDeleteProtected,
    })),
    config.afterDays,
    now
  );

  // Episodes have no protection flag of their own - they inherit their series'
  const episodes = db
    .select({
      id: watchedEpisodes.id,
      lastWatchedAt: watchedEpisodes.lastWatchedAt,
      seriesProtected: watchedSeries.autoDeleteProtected,
    })
    .from(watchedEpisodes)
    .leftJoin(watchedSeries, eq(watchedEpisodes.seriesId, watchedSeries.id))
    .all();

  const expiredEpisodes = selectExpired(
    episodes.map((episode) => ({
      id: episode.id,
      lastWatchedAt: episode.lastWatchedAt,
      isProtected: episode.seriesProtected === true,
    })),
    config.afterDays,
    now
  );

  if (!expiredMovies.length && !expiredEpisodes.length) {
    logger.debug(`Auto-delete: nothing has been watched for over ${config.afterDays} days`, {
      source: 'auto-delete',
    });

    return { ...idle, ran: true };
  }

  logger.info(
    `Auto-delete: ${expiredMovies.length} movies and ${expiredEpisodes.length} episodes watched over ${config.afterDays} days ago`,
    { source: 'auto-delete' }
  );

  const result = await deleteSelectedItems(expiredMovies, expiredEpisodes);

  if (result.failures.length) {
    logger.warn(`Auto-delete: ${result.failures.length} items could not be deleted`, {
      source: 'auto-delete',
      meta: { failures: result.failures },
    });
  }

  return {
    ran: true,
    deletedMovies: result.deletedMovies,
    deletedEpisodes: result.deletedEpisodes,
    failures: result.failures.length,
  };
}
