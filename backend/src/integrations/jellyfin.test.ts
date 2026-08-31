import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JellyfinClient } from './jellyfin';

// Mock the logger to suppress output during tests
vi.mock('@/services/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('JellyfinClient', () => {
  let client: JellyfinClient;

  beforeEach(() => {
    client = new JellyfinClient({
      url: 'http://localhost:8096',
      apiKey: 'test-api-key',
    });
    mockFetch.mockReset();
  });

  const itemsResponse = (ids: string[]) => ({
    ok: true,
    text: async () =>
      JSON.stringify({
        Items: ids.map((Id) => ({ Id })),
        TotalRecordCount: ids.length,
      }),
  });

  const emptyOk = () => ({ ok: true, text: async () => '' });

  const requestsOf = (method: string) =>
    mockFetch.mock.calls.filter((call) => (call[1] as RequestInit)?.method === method);

  describe('getExistingItemIds', () => {
    it('should not call Jellyfin when given no IDs', async () => {
      const result = await client.getExistingItemIds([]);

      expect(mockFetch).not.toHaveBeenCalled();

      expect(result).toEqual(new Set());
    });

    it('should return only the IDs Jellyfin still knows about', async () => {
      mockFetch.mockResolvedValueOnce(itemsResponse(['a', 'c']));

      const result = await client.getExistingItemIds(['a', 'b', 'c']);

      expect(result).toEqual(new Set(['a', 'c']));
    });
  });

  describe('deleteItems', () => {
    it('should not call Jellyfin when given no IDs', async () => {
      const result = await client.deleteItems([]);

      expect(mockFetch).not.toHaveBeenCalled();

      expect(result).toEqual({ deleted: [], missing: [] });
    });

    it('should delete every item when they all still exist', async () => {
      mockFetch.mockResolvedValueOnce(itemsResponse(['a', 'b']));
      mockFetch.mockResolvedValueOnce(emptyOk());

      const result = await client.deleteItems(['a', 'b']);

      expect(result).toEqual({ deleted: ['a', 'b'], missing: [] });

      expect(requestsOf('DELETE')).toHaveLength(1);

      expect(requestsOf('DELETE')[0][0]).toContain('ids=a,b');
    });

    it('should delete the items that exist and report the ones that do not', async () => {
      // One bad ID used to fail the whole batch, stranding the other two
      mockFetch.mockResolvedValueOnce(itemsResponse(['a', 'c']));
      mockFetch.mockResolvedValueOnce(emptyOk());

      const result = await client.deleteItems(['a', 'b', 'c']);

      expect(result).toEqual({ deleted: ['a', 'c'], missing: ['b'] });

      expect(requestsOf('DELETE')[0][0]).toContain('ids=a,c');
    });

    it('should issue no delete at all when Jellyfin has none of the items', async () => {
      mockFetch.mockResolvedValueOnce(itemsResponse([]));

      const result = await client.deleteItems(['a', 'b']);

      expect(result).toEqual({ deleted: [], missing: ['a', 'b'] });

      expect(requestsOf('DELETE')).toHaveLength(0);
    });
  });
});
