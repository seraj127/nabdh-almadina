import { NextResponse } from 'next/server';
import { DELIVERY_REGIONS } from '@/components/mobile/lib/delivery-zones';

export const dynamic = "force-dynamic";

// Public delivery choices mirror the same approved options used by checkout.
// Do not expose legacy DeliveryZone rows as customer-facing coverage.
export async function GET() {
  const zones = DELIVERY_REGIONS.flatMap((region) =>
    region.zones.map((zone) => ({
      id: zone.id,
      nameAr: zone.nameAr,
      nameEn: zone.nameEn,
      city: region.nameAr,
      area: zone.id === 'tripoli-base' ? '' : zone.nameAr,
      fee: zone.price,
      estimatedDays: 0,
      isActive: true,
    }))
  );

  return NextResponse.json({ zones });
}
