/**
 * Shipping API Integration Framework for نبض المدينة
 * Adapter pattern for connecting with external carrier APIs
 */


// ─── Types ─────────────────────────────────────────────────
export interface CreateShipmentParams {
  orderId: string;
  orderNumber: string;
  senderName: string;
  senderPhone: string;
  senderAddress: string;
  senderCity: string;
  receiverName: string;
  receiverPhone: string;
  receiverAddress: string;
  receiverCity: string;
  receiverArea?: string;
  weight?: number;
  codAmount?: number;
  items: Array<{ name: string; quantity: number; price: number }>;
  notes?: string;
}

export interface CreateShipmentResult {
  success: boolean;
  trackingNumber?: string;
  waybillNumber?: string;
  labelUrl?: string;
  shippingCost?: number;
  estimatedDelivery?: Date;
  error?: string;
  carrierData?: Record<string, any>;
}

export interface TrackingResult {
  status: string;
  location?: string;
  descriptionAr?: string;
  descriptionEn?: string;
  latitude?: number;
  longitude?: number;
  timestamp: Date;
  history: Array<{
    status: string;
    location?: string;
    descriptionAr?: string;
    descriptionEn?: string;
    timestamp: Date;
  }>;
}

export interface RateCalcParams {
  originCity: string;
  destinationCity: string;
  destinationArea?: string;
  weight: number;
  codAmount?: number;
}

export interface RateCalcResult {
  fee: number;
  estimatedDays: number;
  currency: string;
  available: boolean;
}

// ─── Carrier Adapter Interface ──────────────────────────────
interface CarrierAdapter {
  carrierCode: string;
  createShipment(params: CreateShipmentParams): Promise<CreateShipmentResult>;
  cancelShipment(trackingNumber: string): Promise<boolean>;
  trackShipment(trackingNumber: string): Promise<TrackingResult>;
  calculateRate(params: RateCalcParams): Promise<RateCalcResult>;
}

// ─── Fail-closed adapter ────────────────────────────────────
// Carrier-specific API contracts have not yet been supplied or approved.
// No local adapter is allowed to simulate shipment, tracking, cancellation, or rates.
class UnconfiguredCarrierAdapter implements CarrierAdapter {
  carrierCode = 'unconfigured';
  async createShipment(): Promise<CreateShipmentResult> {
    return { success: false, error: 'CARRIER_INTEGRATION_UNAVAILABLE' };
  }
  async cancelShipment(): Promise<boolean> { return false; }
  async trackShipment(): Promise<TrackingResult> {
    throw new Error('CARRIER_TRACKING_UNAVAILABLE');
  }
  async calculateRate(): Promise<RateCalcResult> {
    return { fee: 0, estimatedDays: 0, currency: 'LYD', available: false };
  }
}

const unconfiguredAdapter = new UnconfiguredCarrierAdapter();

export function getCarrierAdapter(_carrierCode: string): CarrierAdapter {
  return unconfiguredAdapter;
}

export async function createShipmentForOrder(
  _orderId: string,
  _carrierId: string
): Promise<CreateShipmentResult> {
  return { success: false, error: 'CARRIER_INTEGRATION_UNAVAILABLE' };
}

export async function syncShipmentTracking(_shipmentId: string): Promise<TrackingResult | null> {
  return null;
}

export async function cancelShipmentWithCarrier(_shipmentId: string, _reason?: string): Promise<boolean> {
  return false;
}

export async function getCarrierRates(
  _params: RateCalcParams
): Promise<Array<RateCalcResult & { carrierId: string; carrierNameAr: string; carrierNameEn: string }>> {
  return [];
}

// Bulk sync is intentionally a no-op until a real carrier API contract is configured.
export async function bulkSyncTracking(): Promise<{ synced: number; failed: number }> {
  return { synced: 0, failed: 0 };
}
