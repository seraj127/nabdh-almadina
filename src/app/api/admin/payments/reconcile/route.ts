import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';
import { runPaymentReconciliation } from '@/lib/reconciliation';

export const runtime = 'nodejs';

// ─── GET|POST /api/admin/payments/reconcile — read-only reconciliation ──────
//
// مصادقة مزدوجة:
//   1) جلسة إدارية عبر requireAdmin — للمشرف البشري.
//   2) رمز داخلي x-recon-token === RECON_INTERNAL_TOKEN — للجدولة الدورية
//      (mini-service). الرمز الافتراضي للساندبوكس معلن وفيه حد معلن:
//      الخدمة تعمل داخل الجهاز فقط (لا منفذ خارجي).
//
// كشف لا إصلاح: التقرير قراءة فقط — لا يعدل أي سجل مالي.
const INTERNAL_TOKEN = process.env.RECON_INTERNAL_TOKEN ?? 'dev-internal-recon-token';

function isInternal(request: NextRequest): boolean {
  const token = request.headers.get('x-recon-token');
  return Boolean(token) && token === INTERNAL_TOKEN;
}

async function handle(request: NextRequest) {
  if (!isInternal(request)) {
    const authError = await requireAdmin(request);
    if (authError) return authError;
  }

  try {
    const report = await runPaymentReconciliation();
    return NextResponse.json(report);
  } catch {
    return NextResponse.json({ error: 'تعذر تنفيذ المطابقة' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  return handle(request);
}

export async function POST(request: NextRequest) {
  return handle(request);
}
