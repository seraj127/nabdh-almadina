// Intentionally disabled: no carrier has been selected or approved for Nabd Al-Madina.
// This legacy script previously created fictional multi-carrier records and
// unapproved coverage/pricing. It must never write those records to any DB.
async function main() {
  if (
    process.env.NODE_ENV === 'production'
    || process.env.ALLOW_SHIPPING_SEED !== 'true'
    || process.env.SUPABASE_DATABASE_URL
    || !(process.env.DATABASE_URL || '').startsWith('file:')
    || process.env.SEED_DATABASE_URL !== process.env.DATABASE_URL
  ) {
    throw new Error('Refusing shipping seed: isolated SQLite and explicit opt-in are required.')
  }

  throw new Error('CARRIER_NOT_APPROVED: configure the single owner-approved carrier before creating carrier records.')
}

main().catch((error) => {
  console.error('[SEED_SHIPPING_DISABLED]', error)
  process.exitCode = 1
})
