import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { HttpStatusError } from './auth.js';

export const HistoryFeatureSchema = z.strictObject({
  type: z.literal('Feature'),
  geometry: z
    .strictObject({
      type: z.literal('LineString'),
      coordinates: z.array(z.tuple([z.number(), z.number()])),
    })
    .nullable(),
  properties: z.strictObject({
    userId: z.string(),
    from: z.string(),
    to: z.string(),
    count: z.number().int().nonnegative(),
    timestamps: z.array(z.string()),
  }),
});

export type HistoryFeature = z.infer<typeof HistoryFeatureSchema>;

const EraseHistoryResponseSchema = z.strictObject({
  ok: z.literal(true),
  deletedRows: z.number().int().nonnegative(),
});

export type EraseHistoryResponse = z.infer<typeof EraseHistoryResponseSchema>;

export type HistoryWindowSpec = '30m' | '2h' | '7d';

/** Default point cap enforced by GET /api/locations/history when no explicit limit is passed. */
export const DEFAULT_HISTORY_LIMIT = 1_000;

export async function fetchHistory(
  windowSpec: HistoryWindowSpec = '30m',
  signal?: AbortSignal,
): Promise<HistoryFeature> {
  const res = await fetch(`/api/locations/history?window=${encodeURIComponent(windowSpec)}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });

  if (!res.ok) {
    throw new HttpStatusError(res.status, `History request failed (${res.status})`);
  }

  const raw: unknown = await res.json();
  const parsed = HistoryFeatureSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('Unexpected history response shape');
  }
  return parsed.data;
}

export async function eraseMyHistory(): Promise<EraseHistoryResponse> {
  const res = await fetch('/api/locations/history', {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    throw new HttpStatusError(res.status, `History erasure failed (${res.status})`);
  }

  const raw: unknown = await res.json();
  const parsed = EraseHistoryResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('Unexpected history erasure response');
  }
  return parsed.data;
}

export function useLocationHistory(options: {
  enabled: boolean;
  windowSpec?: HistoryWindowSpec;
  onUnauthorized?: () => void;
}) {
  const windowSpec: HistoryWindowSpec = options.windowSpec ?? '30m';
  return useQuery({
    queryKey: ['locations', 'history', windowSpec],
    enabled: options.enabled,
    queryFn: async ({ signal }) => {
      try {
        return await fetchHistory(windowSpec, signal);
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 401) {
          options.onUnauthorized?.();
        }
        throw err;
      }
    },
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => {
      if (
        err instanceof HttpStatusError &&
        (err.status === 401 || err.status === 403 || err.status === 429)
      ) {
        return false;
      }
      return failureCount < 1;
    },
  });
}

export function useEraseHistory(onUnauthorized?: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      try {
        return await eraseMyHistory();
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 401) {
          onUnauthorized?.();
        }
        throw err;
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['locations', 'history'] });
    },
  });
}
