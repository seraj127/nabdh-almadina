import { describe, expect, it } from 'vitest';
import { resolveDeliveryPricing } from '@/lib/delivery-pricing';
import { DELIVERY_REGIONS } from '@/components/mobile/lib/delivery-zones';
import { LIBYA_DELIVERY_DATA, getDeliveryPrice } from '@/components/mobile/lib/libya-delivery-data';

describe('resolveDeliveryPricing', () => {
  it('charges 10 LYD for Tripoli without a separately approved area', () => {
    expect(resolveDeliveryPricing('طرابلس', null)).toEqual({
      ok: true,
      fee: 10,
      zone: 'tripoli',
    });
  });

  it('accepts an empty area string for the base Tripoli zone', () => {
    expect(resolveDeliveryPricing('طرابلس', '')).toEqual({
      ok: true,
      fee: 10,
      zone: 'tripoli',
    });
  });

  it.each(['تاجوراء', 'tajoura', 'tajura'])('charges 15 LYD for Tajoura (%s)', (area) => {
    expect(resolveDeliveryPricing('طرابلس', area)).toEqual({
      ok: true,
      fee: 15,
      zone: 'tajoura',
    });
  });

  it.each(['جنزور', 'janzour', 'janzur'])('charges 15 LYD for Janzour (%s)', (area) => {
    expect(resolveDeliveryPricing('طرابلس', area)).toEqual({
      ok: true,
      fee: 15,
      zone: 'janzour',
    });
  });

  it.each([
    'السراج',
    'عين زارة',
    'الخلة',
    'السواني',
    'وادي الربيع',
    'طريق المشتل',
    'البيفي',
    'الكريمية',
    'طريق المطار',
    'شارع الخلاطات',
    'النادي الدبلوماسي',
    'مشروع الهضبة',
    'الكحيلي',
    'بئر اسطى ميلاد',
    'شوارع الكهرباء 4',
  ])('rejects stopped Tripoli area %s', (area) => {
    expect(resolveDeliveryPricing('طرابلس', area)).toEqual({
      ok: false,
      code: 'AREA_NOT_SERVED',
    });
  });

  it.each(['بنغازي', 'مصراتة', 'سبها', 'الزاوية', 'زوارة'])(
    'rejects unsupported city %s',
    (city) => {
      expect(resolveDeliveryPricing(city, '')).toEqual({
        ok: false,
        code: 'CITY_NOT_SERVED',
      });
    }
  );

  it('exposes only the three approved customer delivery choices', () => {
    expect(DELIVERY_REGIONS).toHaveLength(1);
    expect(DELIVERY_REGIONS[0].zones.map(({ id, nameAr, price }) => [id, nameAr, price])).toEqual([
      ['tripoli-base', 'طرابلس', 10],
      ['tajoura', 'تاجوراء', 15],
      ['janzour', 'جنزور', 15],
    ]);
    expect(LIBYA_DELIVERY_DATA).toHaveLength(1);
    expect(LIBYA_DELIVERY_DATA[0].areas.map(({ name, price }) => [name, price])).toEqual([
      ['داخل طرابلس', 10],
      ['تاجوراء', 15],
      ['جنزور', 15],
    ]);
    expect(DELIVERY_REGIONS.flatMap((region) => region.zones).every(
      (zone) => zone.durationAr === '' && zone.durationEn === ''
    )).toBe(true);
    expect(LIBYA_DELIVERY_DATA.flatMap((region) => region.areas).every(
      (area) => area.duration === ''
    )).toBe(true);
  });

  it('maps the three approved mobile choices to the authoritative fees', () => {
    expect(getDeliveryPrice('طرابلس', '')).toBe(10);
    expect(getDeliveryPrice('طرابلس', 'داخل طرابلس')).toBe(10);
    expect(getDeliveryPrice('طرابلس', 'تاجوراء')).toBe(15);
    expect(getDeliveryPrice('طرابلس', 'جنزور')).toBe(15);
  });

  it('does not fall back to a free or default fee for unsupported saved addresses', () => {
    expect(getDeliveryPrice('طرابلس', 'السراج')).toBe(0);
    expect(getDeliveryPrice('بنغازي', '')).toBe(0);
  });

  it('normalizes Arabic diacritics and letter variants', () => {
    expect(resolveDeliveryPricing('طَرَابُلُس', null)).toMatchObject({
      ok: true,
      fee: 10,
    });
  });

  it('rejects unapproved cities and areas instead of falling back to a default fee', () => {
    expect(resolveDeliveryPricing('بنغازي', null)).toEqual({
      ok: false,
      code: 'CITY_NOT_SERVED',
    });
    expect(resolveDeliveryPricing('طرابلس', 'عين زارة')).toEqual({
      ok: false,
      code: 'AREA_NOT_SERVED',
    });
  });
});
