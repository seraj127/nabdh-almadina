# Resala SMS integration

## Current implementation state

- The server-side client is in `src/lib/resala/client.ts`.
- Password-reset OTP delivery calls Resala's `POST /pins` endpoint.
- PIN values are never returned to the browser and are stored as bcrypt hashes in the existing `OTPVerification.code` field.
- Provider calls are not automatically retried because a timeout can occur after delivery.
- The configured API base URL currently targets Resala's development host: `https://dev.resala.ly/api/v1`.
- No live activation is implied by this code. Production host, credentials, sender registration, and template IDs must be confirmed separately.

## Required runtime secret

Set `RESALA_API_KEY` in the deployment environment's secret manager. The value must start with `rsl_`. Never commit it to Git, place it in a `NEXT_PUBLIC_*` variable, or send it to a client.

## Password reset

The existing `/api/auth/forgot-password` route supports `send`, `verify`, and `reset` actions. The send action now requests a provider PIN, hashes it before persistence, and responds without the PIN. Verification and reset compare the submitted PIN against the stored hash. Existing plaintext records remain temporarily verifiable until expiry for a safe transition.

The current limiter is process-memory based. It is not a distributed rate limiter and must be replaced or supplemented by shared storage before multi-instance production deployment.

## Template messages

The client supports `POST /messages/send-template`, but no order-event templates are wired yet. Before wiring them, obtain the approved `sms_template_id`, exact placeholder names/ordering, and active sender names for Libyana and Almadar. Invalid recipient rows are intentionally passed through so Resala can report them in `invalid_numbers`.

## Production activation checklist

1. Add `RESALA_API_KEY` as a deployment secret.
2. Confirm the exact production API base URL with Resala; do not infer it from the development hostname.
3. Confirm the production sender IDs/names and their activation on each carrier.
4. Confirm the approved OTP and order-notification template IDs and placeholder definitions.
5. Run a controlled test to a phone number owned by the account operator and inspect Resala's sent-message history.
6. Verify delivery and failure behavior before enabling customer-wide sends.

No production secret, sender, template, or live send is configured by this repository change.
