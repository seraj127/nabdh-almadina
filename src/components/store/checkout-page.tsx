'use client';

import { useState, useMemo, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowLeft,
  ArrowRight,
  MapPin,
  Truck,
  CreditCard,
  CheckCircle2,
  Circle,
  Plus,
  Home,
  Building2,
  Package,
  Banknote,
  Receipt,
  ShieldCheck,
  Clock,
  ChevronDown,
  ChevronUp,
  Search,
  X,
  Loader2,
  Phone,
  User,
  StickyNote,
  Wallet,
  Check,
  AlertCircle,
  PartyPopper,
  ShoppingBag,
  RotateCcw,
  Pencil,
  Trash2,
  Copy,
  CheckCheck,
  Tag,
  BadgePercent,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Label } from '@/components/ui/label';
import { useCartStore, type CartItem } from '@/stores/cart-store';
import { useUIStore } from '@/stores/ui-store';
import { useLanguageStore } from '@/stores/language-store';
import { useCouponStore, calcCouponDiscount, validateCouponForSubtotal } from '@/stores/coupon-store';
import { useShallow } from 'zustand/react/shallow';
import { DELIVERY_REGIONS, type DeliveryZone, type DeliveryRegion, findDeliveryZone } from '@/components/mobile/lib/delivery-zones';
import { resolveDeliveryPricing } from '@/lib/delivery-pricing';
import { cn } from '@/lib/utils';

// ─── Types ─────────────────────────────────────────────────────────────
type CheckoutStep = 'address' | 'payment' | 'review';

interface SavedAddress {
  id: string;
  label: string;
  address: string;
  city: string;
  area: string;
  notes: string;
  isDefault: boolean;
  zoneId?: string;
}

// ─── Step Config ───────────────────────────────────────────────────────
const STEPS: { key: CheckoutStep; iconAr: string; iconEn: string }[] = [
  { key: 'address', iconAr: 'العنوان والشحن', iconEn: 'Address & Shipping' },
  { key: 'payment', iconAr: 'الدفع', iconEn: 'Payment' },
  { key: 'review', iconAr: 'المراجعة', iconEn: 'Review' },
];

// ─── Animated Number ───────────────────────────────────────────────────
function AnimNum({ value }: { value: number }) {
  return <>{value.toFixed(2)}</>;
}

// ─── Helper: find zone + region for a saved address ───
function findZoneAndRegion(addr: SavedAddress): { zone: DeliveryZone; region: DeliveryRegion } | null {
  // Validate the complete city/area pair with the same resolver as order creation.
  const pricing = resolveDeliveryPricing(addr.city, addr.area || '');
  if (!pricing.ok) return null;

  const zoneId = pricing.zone === 'tripoli' ? 'tripoli-base' : pricing.zone;
  const zone = DELIVERY_REGIONS.flatMap((item) => item.zones).find((item) => item.id === zoneId);
  if (!zone) return null;
  const region = DELIVERY_REGIONS.find((item) => item.zones.some((candidate) => candidate.id === zone.id));
  return region ? { zone, region } : null;
}