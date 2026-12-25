import { NextRequest, NextResponse } from 'next/server';

/**
 * Simple in-memory rate limiter for API routes.
 * Tracks requests by IP or identifier within a time window.
 *
 * ⚠️ DOCUMENTED LIMITATION (owner decision AUTH-04):
 * This store lives inside ONE Node.js process. It is NOT shared across
 * processes, replicas, or deployments, and it resets on every restart.
 * It is an INTERIM mitigation only — not a final shared solution.
 * A final solution requires a persistent, shared counter store (e.g. a
 * database table) which needs separate owner approval (schema change).
 */

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

const store = new Map<string, RateLimitEntry>();

// Clean up expired entries every 5 minutes
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (now > entry.resetTime) {
        store.delete(key);
      }
    }
  }, 5 * 60 * 1000);
}

export interface RateLimitOptions {
  /** Maximum number of requests allowed in the window */
  limit: number;
  /** Time window in milliseconds */
  windowMs: number;
}

/**
 * Check if a request should be rate limited by its IP address.
 * Returns null if allowed, or a Response object if rate limited.
 */
export function checkRateLimit(
  request: NextRequest,
  options: RateLimitOptions = { limit: 10, windowMs: 60 * 1000 }
): NextResponse | null {
  // Get identifier (IP address or fallback)
  const forwarded = request.headers.get('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown';
  return checkLimit(`ip:${ip}`, options);
}

/**
 * Check a rate limit for an explicit identity key (e.g. `route:userId`).
 * Use this for authenticated financial endpoints where the actor identity
 * (from the verified session) is more precise than an IP address.
 *
 * Same interim limitations as checkRateLimit apply.
 */
export function checkRateLimitIdentity(
  _request: NextRequest,
  identityKey: string,
  options: RateLimitOptions
): NextResponse | null {
  return checkLimit(`id:${identityKey}`, options);
}

// ─── Internal ────────────────────────────────────────────────
function checkLimit(key: string, options: RateLimitOptions): NextResponse | null {
  const now = Date.now();
  const entry = store.get(key);

  if (!entry || now > entry.resetTime) {
    // New window
    store.set(key, { count: 1, resetTime: now + options.windowMs });
    return null;
  }

  entry.count++;

  if (entry.count > options.limit) {
    const retryAfter = Math.ceil((entry.resetTime - now) / 1000);
    return NextResponse.json(
      { error: 'Too many requests. Please try again later.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(retryAfter),
          'X-RateLimit-Limit': String(options.limit),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(Math.ceil(entry.resetTime / 1000)),
        },
      }
    );
  }

  return null;
}
