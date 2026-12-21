import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { checkRateLimit } from '../rate-limit';

function request(path: string, ip: string) {
  return new NextRequest(`http://localhost${path}`, {
    headers: { 'x-forwarded-for': ip },
  });
}

describe('route-scoped rate limiting', () => {
  it('keeps separate route counters for the same client IP', () => {
    const loginRequest = request('/api/auth/login', '198.51.100.41');
    const registerRequest = request('/api/auth/register', '198.51.100.41');
    const policy = { limit: 1, windowMs: 60_000 };

    expect(checkRateLimit(loginRequest, policy)).toBeNull();
    expect(checkRateLimit(loginRequest, policy)?.status).toBe(429);

    // Exhausting the login allowance must not consume registration's allowance.
    expect(checkRateLimit(registerRequest, policy)).toBeNull();
    expect(checkRateLimit(registerRequest, policy)?.status).toBe(429);
  });

  it('keeps different policies on the same route in separate counters', () => {
    const req = request('/api/auth/policy-check', '198.51.100.42');

    expect(checkRateLimit(req, { limit: 1, windowMs: 60_000 })).toBeNull();
    expect(checkRateLimit(req, { limit: 5, windowMs: 60_000 })).toBeNull();
  });
});
