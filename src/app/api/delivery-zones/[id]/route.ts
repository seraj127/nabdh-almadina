import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── PUT: Update a delivery zone ───
export async function PUT(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    { error: 'سياسة مناطق التوصيل وأسعارها ثابتة ولا تقبل التعديل من هذا المسار', code: 'DELIVERY_POLICY_FIXED' },
    { status: 409 }
  );
}

// Legacy deletion is disabled: the three approved delivery identities are policy data.
export async function DELETE(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    { error: 'لا يمكن حذف مناطق التوصيل المعتمدة', code: 'DELIVERY_POLICY_FIXED' },
    { status: 409 }
  );
}
