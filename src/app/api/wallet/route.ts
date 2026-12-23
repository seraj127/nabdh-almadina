import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth-utils';
import { serializeDecimal } from '@/lib/serialize';
import { checkRateLimitIdentity } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// GET /api/wallet — fetch own wallet balance + recent transactions
// ═══════════════════════════════════════════════════════════════════════
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId } = authResult;

    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, walletBalance: true },
    });

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const transactions = await db.walletTransaction.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    return NextResponse.json({
      balance: serializeDecimal(user.walletBalance),
      transactions: serializeDecimal(transactions),
    });
  } catch (error) {
    console.error('[WALLET_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch wallet data' },
      { status: 500 }
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════
// POST /api/wallet — customer deposit REQUEST (cash or bank transfer)
//
// SECURITY (Phase 1 / C-01):
// A deposit NEVER credits walletBalance here. Both cash and bank-transfer
// deposits create a PENDING WalletTransaction only. The balance is credited
// exclusively by an admin approval (POST /api/admin/users/wallet with
// action=approve) inside ONE atomic conditional transaction that also
// writes the authoritative AuditLog approval record.
//
// The `description` written here is display text for the customer — it is
// NOT an approval record and must never be read as one.
//
// Interim per-instance rate limit: 5 deposit requests / hour / user.
// (in-memory store — see src/lib/rate-limit.ts documented limitations)
// ═══════════════════════════════════════════════════════════════════════
export async function POST(request: NextRequest) {
  try {
    const session = await requireAuth(request);
    if (session instanceof NextResponse) return session;
    const userId = session.userId;

    // Interim per-instance rate limit (documented limitation — not a final
    // shared solution; see src/lib/rate-limit.ts).
    const limited = checkRateLimitIdentity(request, `wallet-deposit:${userId}`, {
      limit: 5,
      windowMs: 60 * 60 * 1000,
    });
    if (limited) return limited;

    const body = await request.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { userId: bodyUserId, amount, paymentMethod } = body as {
      userId?: string;
      amount?: unknown;
      paymentMethod?: string;
    };

    // ── Ownership: deposit target must be the authenticated user ────
    if (bodyUserId !== undefined && bodyUserId !== userId) {
      return NextResponse.json(
        { error: 'Forbidden – you can only deposit to your own wallet' },
        { status: 403 }
      );
    }

    // ── Validation ────────────────────────────────────────────────────
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      return NextResponse.json(
        { error: 'amount is required and must be a finite number' },
        { status: 400 }
      );
    }

    // Amount must have at most 2 decimal places (LYD cents).
    if (Math.round(amount * 100) / 100 !== amount) {
      return NextResponse.json(
        { error: 'amount may not have more than 2 decimal places' },
        { status: 400 }
      );
    }

    if (amount < 10) {
      return NextResponse.json(
        { error: 'Minimum deposit amount is 10 LYD' },
        { status: 400 }
      );
    }

    if (amount > 5000) {
      return NextResponse.json(
        { error: 'Maximum deposit amount is 5,000 LYD' },
        { status: 400 }
      );
    }

    if (!paymentMethod || !['cash', 'bank_transfer'].includes(paymentMethod)) {
      return NextResponse.json(
        { error: 'paymentMethod must be "cash" or "bank_transfer"' },
        { status: 400 }
      );
    }

    // ── Verify user exists ────────────────────────────────────────────
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, walletBalance: true },
    });

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // ── Create PENDING deposit request (NO balance change here) ───────
    const descriptionAr =
      paymentMethod === 'cash'
        ? `طلب إيداع نقدي - ${amount} د.ل (بانتظار موافقة الإدارة)`
        : `طلب إيداع تحويل بنكي - ${amount} د.ل (بانتظار المراجعة)`;
    const descriptionEn =
      paymentMethod === 'cash'
        ? `Cash deposit request - ${amount} LYD (pending admin approval)`
        : `Bank transfer deposit request - ${amount} LYD (pending review)`;

    const transaction = await db.walletTransaction.create({
      data: {
        userId,
        type: 'deposit',
        amount,
        currency: 'LYD',
        description: descriptionAr,
        status: 'pending',
      },
    });

    return NextResponse.json(
      {
        transaction: serializeDecimal(transaction),
        balance: serializeDecimal(user.walletBalance),
        pendingApproval: true,
        message:
          'تم تسجيل طلب الإيداع وهو بانتظار موافقة الإدارة — لن يتغير رصيدك قبل الموافقة',
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('[WALLET_POST]', error);
    return NextResponse.json(
      { error: 'Failed to process wallet deposit' },
      { status: 500 }
    );
  }
}
