// Approved customer-facing delivery options.
// Historical zone records are not modified by this presentation dataset.

export interface DeliveryZone {
  id: string;
  nameAr: string;
  nameEn: string;
  price: number;
  /** Legacy compatibility only; customer-facing delivery-time promises are disabled. */
  durationAr: string;
  durationEn: string;
}

export interface DeliveryRegion {
  id: string;
  nameAr: string;
  nameEn: string;
  zones: DeliveryZone[];
}

const TRIPOLI_ZONES: DeliveryZone[] = [
  { id: 'tripoli-base', nameAr: 'طرابلس', nameEn: 'Tripoli', price: 10, durationAr: '', durationEn: '' },
  { id: 'tajoura', nameAr: 'تاجوراء', nameEn: 'Tajoura', price: 15, durationAr: '', durationEn: '' },
  { id: 'janzour', nameAr: 'جنزور', nameEn: 'Janzour', price: 15, durationAr: '', durationEn: '' },
];

export const DELIVERY_REGIONS: DeliveryRegion[] = [
  {
    id: 'tripoli',
    nameAr: 'طرابلس',
    nameEn: 'Tripoli',
    zones: TRIPOLI_ZONES,
  },
];

export function findDeliveryZone(query: string): DeliveryZone | null {
  const normalizedQuery = query.trim().toLocaleLowerCase('en');
  for (const region of DELIVERY_REGIONS) {
    for (const zone of region.zones) {
      if (
        zone.nameAr === query.trim() ||
        zone.nameEn.toLocaleLowerCase('en') === normalizedQuery
      ) {
        return zone;
      }
    }
  }
  return null;
}

export function getDeliveryFeeForArea(areaName: string): number {
  return findDeliveryZone(areaName)?.price ?? 0;
}

/** Delivery-time estimates are intentionally not provided. */
export function getDeliveryDurationForArea(_areaName: string, _language: 'ar' | 'en'): string {
  return '';
}

export function getAllDeliveryZones(): DeliveryZone[] {
  return DELIVERY_REGIONS.flatMap((region) => region.zones);
}

export const DELIVERY_PRICE_RANGE = {
  min: Math.min(...getAllDeliveryZones().map((zone) => zone.price)),
  max: Math.max(...getAllDeliveryZones().map((zone) => zone.price)),
};

/** @deprecated Use DeliveryRegion instead */
export type DeliveryArea = DeliveryZone;

/** @deprecated Use DELIVERY_REGIONS instead */
export const DELIVERY_ZONES = DELIVERY_REGIONS;
