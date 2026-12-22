# Dependency migration readiness — 2026-12-22

Scope: GitHub branch `fix/p0-critical-repairs` only. This is an evidence record and migration plan, not authorization to merge, deploy, migrate a database, or change production configuration.

## Verified branch state

- Repair branch after the latest CI-generated lockfile commit: `a783fdf6fdc4195ee0acfcdd7ed84ea8b5cdebb7`.
- `main` remains `f6b887b16d14dc7b5c317153bbfe5739954dc29f`.
- `package.json` and `package-lock.json` were updated on the repair branch; lockfile SHA: `f5dd3e7a3ca9947974b964afcbe72b2b47198e75`.
- No production database was contacted. The CI integration database is a runner-temporary SQLite file.

## Safe current-major alignment completed

- Removed the redundant `@types/bcryptjs` stub package; `bcryptjs` provides its own types.
- Aligned Expo SDK 54 and React versions after `npx expo install --check` identified mismatches:
  - Expo range `~54.0.37` (lock resolves `54.0.38`).
  - React and React DOM `19.1.0`.
  - `@types/react` `~19.1.10`, `@types/react-dom` `~19.1.7`.
- The Expo compatibility check now reports: `Dependencies are up to date`.
- Current locked versions include Next `16.5.3`, Vitest `4.1.12`, Capacitor Android/CLI `8.7.1`, Expo `54.0.38`, Prisma CLI/client `6.19.3`.
- CI also refreshed compatible transitive packages within their declared ranges. No arbitrary major override was introduced.

## Prisma 7 readiness review — migration not yet safe to apply

Evidence from the current branch:

1. Two independent schemas are maintained:
   - `prisma/schema.prisma`: SQLite, client output `src/generated/sqlite`.
   - `prisma/schema.postgresql.prisma`: PostgreSQL, client output `src/generated/postgresql`.
2. `src/lib/db.ts` constructs two different Prisma clients and currently supplies `datasourceUrl` at runtime. It also exposes a shared proxy typed as the SQLite client and casts the PostgreSQL client to that type.
3. No `prisma.config.ts` exists. The legacy `package.json#prisma.seed` setting is deprecated in Prisma 6 and is scheduled for removal in Prisma 7.
4. `prisma/seed.ts` performs destructive deletes but contains explicit isolation and opt-in guards. It must not be run as part of a version migration.
5. Both current schemas validate and both Prisma 6.19.3 clients generate successfully in CI without opening a database connection.

Prisma 7 is a coordinated runtime and CLI migration, not a version-number-only update. The npm advisory recommends Prisma `7.10.1`, but applying it directly would leave unresolved design decisions:

- Move CLI datasource and seed configuration out of `package.json#prisma` into Prisma config, while keeping the two provider-specific schema invocations deterministic.
- Select and install separate runtime driver adapters for SQLite and PostgreSQL (for example, a SQLite adapter suitable for local file databases and a PostgreSQL adapter suitable for the production provider).
- Refactor client construction so the correct adapter and generated client are paired for each provider; remove the unsafe shared-client cast/proxy assumptions where necessary.
- Confirm the generator/output strategy for both schemas under Prisma 7.
- Run schema validation and client generation for both providers, TypeScript, full tests, isolated SQLite integration tests, PostgreSQL adapter smoke tests against an ephemeral service, and the production build.
- Do not run migrations, `db push`, seed, or connect to production as part of the upgrade.

Decision: keep Prisma 6.19.3 in this branch until the adapter/config design is implemented and verified in a dedicated migration change. The current audit's Prisma finding remains open.

## Expo and mobile dependency review

- Expo SDK 54 is now internally aligned according to `expo install --check`.
- The npm audit's Expo-related high findings are not fixed by SDK 54 patch alignment. npm reports Expo `58.1.4` as the major-version fix path for the Expo CLI/config/asset/constant/Metro/prebuild dependency family.
- The Expo CLI currently pulls `tar@7.5.24`; Metro pulls `image-size@1.2.1`; Expo config/fingerprint packages pull vulnerable `glob`/`minimatch` lines. Their parent semver constraints prevent a safe blanket override.
- `app.json` declares Android package `com.anonymous.nextjs_tailwind_shadcn_ts`, while `capacitor.config.ts` and `android/app/build.gradle` declare `com.nabdalmadina.app`. Do not run Expo prebuild or regenerate native files until the intended application ID and build path are confirmed.
- Expo 58 must be treated as a separate mobile-platform upgrade: review its React Native/Android toolchain requirements, plugins, native project diffs, app identity, and build pipeline before changing the SDK.
- Capacitor CLI remains on major 8. npm's suggested `@capacitor/cli@0.0.113` fix is not a valid upgrade path and must not be applied.

## Remaining dependency advisories

The completed CI audit after the lockfile refresh reports:

- Full tree: 21 vulnerabilities — 18 high, 3 moderate, 0 critical.
- Production-only tree: 19 vulnerabilities — 16 high, 3 moderate, 0 critical.

Important unresolved families include Expo SDK 54 dependencies, Prisma 6 configuration/deepmerge dependencies, `image-size`, `tar`, and plist/Xcode chains. The lockfile refresh did not eliminate these findings. Keep the audit open; do not describe the project as vulnerability-free.

Recharts 2.15.4 is also on an inactive major line. Recharts 3 requires a separate API/visual regression review; it is not an automatic security patch. Lucide remains on 0.525.0 because the attempted 1.x upgrade removed social-brand icon exports used by the app.

## CI and protected test status

Run: https://github.com/seraj127/nabdh-almadina/actions/runs/51132030798

- Both Prisma 6 clients generated; both schema checks passed in the independent diagnostics workflow.
- Unaffected regression suite: 65 files / 405 tests passed.
- TypeScript check passed.
- Production build passed.
- The protected `src/app/api/auth/forgot-password/route.test.ts` remains in the critical test command and still has two failures:
  - It expects HTTP 503, while the route intentionally returns a generic HTTP 200 response to avoid revealing account existence/provider availability.
  - Its mock does not implement `db.oTPVerification.findMany`, causing a TypeError and HTTP 500 in that test.
- Neither the protected test file nor the application behavior was changed to silence these failures. The workflow remains red until the discrepancy is reviewed through an approved change.

## Explicit non-actions

No merge, deploy, production secret change, production database access, schema migration, production seed, or change to `main` was performed.
