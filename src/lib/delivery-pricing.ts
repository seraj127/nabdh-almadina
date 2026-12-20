export type DeliveryPricingResult =
  | { ok: true; fee: 10 | 15; zone: 'tripoli' | 'tajoura' | 'janzour' }
  | { ok: false; code: 'CITY_NOT_SERVED' | 'AREA_NOT_SERVED' };

function normalizeDeliveryName(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .toLocaleLowerCase('en')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Authoritative checkout pricing. Client-provided fees and DeliveryZone rows
 * are intentionally not billing inputs.
 */
export function resolveDeliveryPricing(
  city: string | null | undefined,
  area: string | null | undefined
): DeliveryPricingResult {
  const normalizedCity = normalizeDeliveryName(city);
  if (normalizedCity !== 'طرابلس' && normalizedCity !== 'tripoli') {
    return { ok: false, code: 'CITY_NOT_SERVED' };
  }

  const normalizedArea = normalizeDeliveryName(area);
  if (!normalizedArea) {
    return { ok: true, fee: 10, zone: 'tripoli' };
  }

  if (normalizedArea === 'تاجوراء' || normalizedArea === 'tajoura' || normalizedArea === 'tajura') {
    return { ok: true, fee: 15, zone: 'tajoura' };
  }

  if (normalizedArea === 'جنزور' || normalizedArea === 'janzour' || normalizedArea === 'janzur') {
    return { ok: true, fee: 15, zone: 'janzour' };
  }

  return { ok: false, code: 'AREA_NOT_SERVED' };
}
