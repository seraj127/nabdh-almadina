// Delivery choices exposed to customer-facing mobile flows.
// Billing remains authoritative in src/lib/delivery-pricing.ts.

import { resolveDeliveryPricing } from '@/lib/delivery-pricing';

export interface DeliveryArea {
  name: string;
  price: number;
  /** Retained for legacy component compatibility; no delivery-time promise is made. */
  duration: string;
}

export interface DeliveryRegion {
  id: string;
  nameAr: string;
  nameEn: string;
  icon: string;
  isTripoli: boolean;
  areas: DeliveryArea[];
}

const TRIPOLI_AREAS: DeliveryArea[] = [
  { name: 'داخل طرابلس', price: 10, duration: '' },
  { name: 'تاجوراء', price: 15, duration: '' },
  { name: 'جنزور', price: 15, duration: '' },
];

export const LIBYA_DELIVERY_DATA: DeliveryRegion[] = [
  {
    id: 'tripoli',
    nameAr: 'طرابلس',
    nameEn: 'Tripoli',
    icon: '🏛️',
    isTripoli: true,
    areas: TRIPOLI_AREAS,
  },
];

/** Return the authoritative fee; unsupported saved addresses fail closed at zero. */
export function getDeliveryPrice(city: string, area: string): number {
  const billingArea = area === 'داخل طرابلس' ? '' : area;
  const result = resolveDeliveryPricing(city, billingArea);
  return result.ok ? result.fee : 0;
}

/** No delivery-time estimate is currently promised to customers. */
export function getDeliveryDuration(_city: string, _area: string): string {
  return '';
}

export function getAreasForRegion(regionId: string): DeliveryArea[] {
  const region = LIBYA_DELIVERY_DATA.find((item) => item.id === regionId);
  return region ? region.areas : [];
}

export function findRegionByAreaName(areaName: string): DeliveryRegion | undefined {
  return LIBYA_DELIVERY_DATA.find((region) =>
    region.areas.some((area) => area.name === areaName)
  );
}
