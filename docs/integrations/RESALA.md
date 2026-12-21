# Resala SMS integration

## Current implementation state

- The server-side client is in `src/lib/resala/client.ts`.
- Password-reset and customer-registration OTP delivery call Resala's `POST /pins` endpoint.
- PIN values are never returned to the browser and are stored as bcrypt hashes in the existing `OTPVerification.code` field. Registration hashes use a `register:` purpose prefix so they cannot be accepted by the password-reset flow.
- Customer self-registration now requires a valid registration OTP before account creation. The code expires after five minutes and is consumed atomically with account creation; the existing database schema is reused without a migration.
- Registration OTP requests return the same generic response for existing and eligible new phone numbers; an already-registered number is not sent an OTP, and the endpoint does not disclose account existence.
- New Google OAuth identities cannot create customer accounts directly. Customers must first register with a mobile number and complete SMS verification; Google can be linked after an account exists.
- Provider calls are not automatically retried because a timeout can occur after delivery.
- The configured API base URL currently targets Resala's development host: `https://dev.resala.ly/api/v1`.
- No live activation is implied by this code. Production host, credentials, sender registration, and template IDs must be confirmed separately.

## Required runtime secret

Set `RESALA_API_KEY` in the deployment environment's secret manager. The value must start with `rsl_`. Never commit it to Git, place it in a `NEXT_PUBLIC_*` variable, or send it to a client.

## Password reset

The existing `/api/auth/forgot-password` route supports `send`, `verify`, and `reset` actions. The send action requests a provider PIN, hashes it before persistence, and responds without the PIN. If provider acceptance succeeds but hashing/database persistence fails, the route suppresses automatic retries and returns the generic response; the customer may still receive a PIN that cannot be verified. This external-provider/database consistency gap remains. Verification and reset compare the submitted PIN against the stored hash. Existing plaintext records remain temporarily verifiable until expiry for a safe transition.

### Verified deployment blockers and reliability gaps

- The send and verify/reset attempt counters are in process memory. The shared `src/lib/rate-limit.ts` helper is also backed by a process-local `Map`, not a distributed store. Its key includes the route path, client IP, and limit/window policy, so separate routes and policies have separate counters. Login and registration use this helper; the forgot-password route has additional phone-keyed in-memory send/verify counters. These limits can reset on process restart and differ across instances, so none is sufficient as the sole production abuse control in a multi-instance deployment. The helper currently trusts `x-forwarded-for` / `x-real-ip`; the deployment's trusted-proxy behavior has not been independently verified. No Redis/Upstash or other distributed rate-limit backend is currently declared in `package.json`.
- The send and reset paths now search canonical and legacy Libyan phone variants (`+218...`, `09...`, and `9...`) consistently with login.
- The send path calls Resala before persisting the PIN hash. If provider delivery succeeds but database persistence fails, the customer may receive a PIN that the application cannot verify. The external SMS request and database write cannot be made one atomic transaction; this failure window needs explicit recovery design and monitoring.
- The send action now returns the same generic success response for unknown accounts and Resala/OTP-persistence failures, reducing the provider-failure account-enumeration side channel. Internal logs record only the error type, not the phone, PIN, or token. This does not prove resistance to timing or infrastructure side channels.
- Registration phone verification is implemented on the isolated `fix/p0-critical-repairs` branch, including a server-side OTP endpoint, UI flow, one-time atomic consumption, and route regression tests. It is not merged or deployed. Do not treat production registration as protected until the branch checks pass and the change is deliberately released.
- The protected legacy test file `src/app/api/auth/forgot-password/route.test.ts` currently has two failures: one expects HTTP 503 where the route returns the generic HTTP 200 response, and another uses an incomplete Prisma mock without `oTPVerification.findMany`. This file is intentionally not modified or excluded. In the latest completed workflow for commit `17ab557fbd669ca6baca3045bd20ca60455f400d`, 44 of 45 test files passed (216 of 218 tests), including all 5 registration OTP tests; the independent TypeScript check passed.

These items are release blockers to resolve and verify before enabling password recovery or registration broadly in production. Do not claim production readiness based only on the passing Resala client unit tests.

## Template messages

The client supports `POST /messages/send-template`, but no order-event templates are wired yet. Before wiring them, obtain the approved `sms_template_id`, exact placeholder names/ordering, and active sender names for Libyana and Almadar. Invalid recipient rows are intentionally passed through so Resala can report them in `invalid_numbers`.

## Production activation checklist

1. Add `RESALA_API_KEY` as a deployment secret.
2. Confirm the exact production API base URL with Resala; do not infer it from the development hostname.
3. Confirm the production sender IDs/names and their activation on each carrier.
4. Confirm the approved OTP and order-notification template IDs and placeholder definitions.
5. Replace process-local OTP throttles with shared, atomic rate-limit/lockout storage and define abuse monitoring.
6. Design and test recovery behavior for provider-accepted/database-persistence-failed requests; do not blindly retry timed-out SMS requests.
7. Remove the account-enumeration difference across provider failure and unknown-account cases without falsely telling a customer that an SMS was delivered.
8. Review and release the mandatory phone-verification implementation from `fix/p0-critical-repairs`; verify that all customer-creation entry points remain gated.
9. Require the registration route tests, TypeScript check, and CI run to pass before merge.
10. Run a controlled test to a phone number owned by the account operator and inspect Resala's sent-message history.
11. Verify delivery and failure behavior before enabling customer-wide sends.

No production secret, sender, template, or live send is configured by this repository change.
