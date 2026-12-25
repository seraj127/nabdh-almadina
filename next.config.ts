import type { NextConfig } from 'next'
import path from 'path'

const isMobileBuild = process.env.BUILD_MOBILE === '1'
const capacitorServerUrl = process.env.CAPACITOR_SERVER_URL || process.env.NEXT_PUBLIC_APP_URL || ''

if (isMobileBuild && !capacitorServerUrl) {
  throw new Error('CAPACITOR_SERVER_URL or NEXT_PUBLIC_APP_URL is required for the mobile build')
}

const nextConfig: NextConfig = {
  // The mobile app loads the deployed Next.js server through Capacitor. It must
  // not use static export because this project contains dynamic API routes.
  output: isMobileBuild ? 'standalone' : process.env.VERCEL ? undefined : 'standalone',
  // Pin tracing to this project so a stray lockfile in a parent folder (e.g. D:\bun.lock)
  // cannot make the standalone output nest under the inferred workspace root.
  outputFileTracingRoot: path.join(__dirname),
  reactStrictMode: true,
  devIndicators: false,
  // Types must be fixed, not hidden, in CI and release builds.
  typescript: { ignoreBuildErrors: false },
  ...(isMobileBuild ? { images: { unoptimized: true } } : {}),
  // Keep dev-mode memory low: this app is a single large SPA, and the webpack
  // dev build previously grew to ~2GB RSS and got OOM-killed in constrained
  // environments. These flags bound the compiled-page cache in memory.
  ...(process.env.NODE_ENV === 'development'
    ? {
        onDemandEntries: { maxInactiveAge: 30_000, pagesBufferLength: 2 },
        experimental: {
          webpackMemoryOptimizations: true,
          // إصلاح جذري (P0): reactDebugChannel مضبوط افتراضياً على true في
          // Next 16.4.6، وفي هذه البيئة لا تكتمل مصافحة قناة التصحيح فيبقى
          // جذر تهييد React معلقاً إلى الأبد — بلا أي خطأ مرئي — ويفقد
          // التطبيق كامل تفاعله. التعطيل الرسمي الوحيد هو هذا المفتاح.
          reactDebugChannel: false,
        },
        // Dev source maps are the single largest webpack memory consumer.
        // Disabling them keeps the dev server under the container memory limit
        // (it was OOM-killed at ~2.4GB RSS while compiling the admin bundle).
        // Additionally, the generated Prisma clients (src/generated/*, ~24MB each
        // with native engine + wasm) are externalized: bundling them into EVERY
        // API route's server chunk made route compiles a memory bomb that stacked
        // on top of the store-page compile and OOM-killed this 4GB workbench.
        // Externalized = plain runtime require(); both generated dirs exist
        // (SQLite + PostgreSQL), exactly as the CI setup steps produce them.
        webpack: (config: { devtool?: unknown; externals?: unknown[] }) => {
          config.devtool = false
          const generatedRoot = path.join(__dirname, 'src', 'generated')
          const externals = Array.isArray(config.externals) ? config.externals : []
          externals.push(function externalizeGeneratedPrisma(
            { request }: { request?: string | null },
            callback: (err?: Error | null, result?: unknown) => void
          ) {
            if (typeof request === 'string' && request.startsWith('@/generated/')) {
              return callback(null, 'commonjs ' + path.join(generatedRoot, request.slice('@/generated/'.length)))
            }
            callback()
          })
          config.externals = externals
          return config
        },
      }
    : {}),
  allowedDevOrigins: [
    'preview-chat-eab2da02-1033-444d-941f-34f38f266f82.space-z.ai',
    'preview-chat-404dd40a-a545-4ae0-93f6-4cdd7d53af87.space-z.ai',
    '.space-z.ai',
    '*.space-z.ai',
    'space-z.ai',
    'localhost',
    '127.0.0.1',
  ],
  async headers() {
    // Next.js dev mode (webpack HMR / react-refresh) compiles modules with eval,
    // so the dev CSP must allow 'unsafe-eval'. Production keeps the strict policy.
    const isDev = process.env.NODE_ENV === 'development'
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // X-Frame-Options: DENY must NOT be sent in dev — the sandbox Preview
          // Panel renders the app inside an iframe, and XFO blocks the iframe
          // render entirely (white screen: HTML fetched, zero JS chunks executed).
          // CSP frame-ancestors below governs embedding; production keeps DENY.
          ...(isDev ? [] : [{ key: 'X-Frame-Options', value: 'DENY' }]),
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          {
            key: 'Content-Security-Policy',
            value: `default-src 'self'; script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https: wss:; media-src 'self' blob: https:; frame-ancestors ${isDev ? "'self' *" : "'self' https://*.space-z.ai http://*.space-z.ai"};`,
          },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        ],
      },
      {
        source: '/api/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          ...(isDev ? [] : [{ key: 'X-Frame-Options', value: 'DENY' }]),
          { key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate' },
        ],
      },
      {
        source: '/(.*)\\.html',
        headers: [
          { key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate' },
        ],
      },
    ]
  },
}

export default nextConfig
