import { describe, expect, it } from 'vitest';
import {
  bulkSyncTracking,
  cancelShipmentWithCarrier,
  createShipmentForOrder,
  getCarrierAdapter,
  getCarrierRates,
  syncShipmentTracking,
} from '../shipping-integration';

describe('shipping integration fail-closed safeguards', () => {
  it('does not expose simulated shipment, tracking, cancellation, or rate operations', async () => {
    const adapter = getCarrierAdapter('libya_post');
    await expect(adapter.createShipment({} as never)).resolves.toMatchObject({
      success: false,
      error: 'CARRIER_INTEGRATION_UNAVAILABLE',
    });
    await expect(adapter.trackShipment('TRACK-1')).rejects.toThrow('CARRIER_TRACKING_UNAVAILABLE');
    await expect(adapter.cancelShipment('TRACK-1')).resolves.toBe(false);
    await expect(adapter.calculateRate({} as never)).resolves.toMatchObject({ available: false });
    await expect(getCarrierRates({} as never)).resolves.toEqual([]);
  });

  it('refuses to create a shipment until a real carrier contract is configured', async () => {
    await expect(createShipmentForOrder('order-1', 'carrier-1')).resolves.toEqual({
      success: false,
      error: 'CARRIER_INTEGRATION_UNAVAILABLE',
    });
  });

  it('does not return tracking data without a configured carrier integration', async () => {
    await expect(syncShipmentTracking('shipment-1')).resolves.toBeNull();
  });

  it('does not report a shipment as cancelled without carrier confirmation', async () => {
    await expect(cancelShipmentWithCarrier('shipment-1')).resolves.toBe(false);
  });

  it('does not claim that a bulk tracking cycle synchronized records', async () => {
    await expect(bulkSyncTracking()).resolves.toEqual({ synced: 0, failed: 0 });
  });
});
