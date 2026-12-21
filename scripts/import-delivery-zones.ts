import { db } from '@/lib/db';

// The only approved delivery identities and fees. This script is intentionally
// opt-in and must only target an isolated SQLite database; it is never run here.
const APPROVED_ZONES = [
  { nameAr: 'طرابلس', nameEn: 'Tripoli', city: 'طرابلس', area: null, fee: 10 },
  { nameAr: 'تاجوراء', nameEn: 'Tajoura', city: 'طرابلس', area: 'تاجوراء', fee: 15 },
  { nameAr: 'جنزور', nameEn: 'Janzour', city: 'طرابلس', area: 'جنزور', fee: 15 },
] as const;

async function main() {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (
    process.env.NODE_ENV === 'production'
    || process.env.ALLOW_DELIVERY_ZONE_IMPORT !== 'true'
    || process.env.SUPABASE_DATABASE_URL
    || !databaseUrl.startsWith('file:')
    || process.env.SEED_DATABASE_URL !== databaseUrl
    || /(?:custom\\.db|dev\\.db|production)/i.test(databaseUrl)
  ) {
    throw new Error('Refusing delivery-zone import: use an isolated SQLite DB and explicit opt-in.')
  }

  for (const zone of APPROVED_ZONES) {
    const existing = await db.deliveryZone.findFirst({
      where: { city: zone.city, area: zone.area },
    });
    const data = {
      nameAr: zone.nameAr,
      nameEn: zone.nameEn,
      city: zone.city,
      area: zone.area,
      fee: zone.fee,
      freeAbove: null,
      estimatedDays: 0,
      isActive: true,
    };

    if (existing) {
      await db.deliveryZone.update({ where: { id: existing.id }, data });
    } else {
      await db.deliveryZone.create({ data });
    }
  }

  console.log('Approved delivery-zone records prepared in the explicitly selected isolated database.');
}

main().catch((error) => {
  console.error('[IMPORT_DELIVERY_ZONES]', error);
  process.exitCode = 1;
});
