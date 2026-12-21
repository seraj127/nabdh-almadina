import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from './route';

describe('legacy carrier rate endpoint fail-closed safeguard', () => {
  it('does not return stale database or static fallback rates', async () => {
    const response = await GET(new NextRequest(
      'http://localhost/api/shipping/calculate?region=central&city=طرابلس'
    ));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      result: null,
      alternatives: [],
      code: 'CARRIER_RATE_UNAVAILABLE',
    });
  });
});
