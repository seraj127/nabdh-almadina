import { describe, expect, it } from 'vitest';
import { resolveDeliveryPricing } from '@/lib/delivery-pricing';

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
