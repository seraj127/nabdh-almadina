import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

/**
 * Auto-generate entry number in format: JE-YYYYMMDD-XXXX
 * Finds the highest existing number for today and increments.
 */
async function generateEntryNumber(): Promise<string> {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const datePrefix = `JE-${y}${m}${d}`;

  // Find entries with today's prefix to determine the next sequence
  const latest = await db.journalEntry.findFirst({
    where: { entryNumber: { startsWith: datePrefix } },
    orderBy: { entryNumber: 'desc' },
    select: { entryNumber: true },
  });

  let seq = 1;
  if (latest) {
    const parts = latest.entryNumber.split('-');
    const lastSeq = parseInt(parts[2], 10);
    if (!isNaN(lastSeq)) {
      seq = lastSeq + 1;
    }
  }

  return `${datePrefix}-${String(seq).padStart(4, '0')}`;
}

/** Only retry the unique constraint for the generated journal entry number. */
function isValidJournalAmount(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value));
}

function isJournalEntryNumberConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown; meta?: { target?: unknown } };
  if (candidate.code !== 'P2002') return false;
  const target = Array.isArray(candidate.meta?.target)
    ? candidate.meta.target.join(' ')
    : String(candidate.meta?.target ?? '');
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return /entryNumber/i.test(`${target} ${message}`);
}

// ─── GET: List journal entries with filters ───
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || '';
    const search = searchParams.get('search') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '20', 10)));
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};

    // Filter by status (draft, posted, voided)
    const validStatuses = ['draft', 'posted', 'voided'];
    if (status && validStatuses.includes(status)) {
      where.status = status;
    }

    // Search by entryNumber or description
    if (search) {
      where.OR = [
        { entryNumber: { contains: search } },
        { descriptionAr: { contains: search } },
        { descriptionEn: { contains: search } },
        { reference: { contains: search } },
      ];
    }

    const [entries, total] = await Promise.all([
      db.journalEntry.findMany({
        where,
        orderBy: { entryDate: 'desc' },
        take: limit,
        skip,
        include: {
          lines: {
            include: {
              account: {
                select: {
                  id: true,
                  code: true,
                  nameAr: true,
                  nameEn: true,
                  type: true,
                },
              },
            },
            orderBy: { id: 'asc' },
          },
        },
      }),
      db.journalEntry.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return NextResponse.json({
      entries: serializeDecimal(entries),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    });
  } catch (error) {
    console.error('[ADMIN_JOURNAL_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch journal entries' },
      { status: 500 }
    );
  }
}

// ─── POST: Create a new journal entry ───
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();

    // Validate: must have at least one description
    const hasArDesc = body.descriptionAr && typeof body.descriptionAr === 'string' && body.descriptionAr.trim();
    const hasEnDesc = body.descriptionEn && typeof body.descriptionEn === 'string' && body.descriptionEn.trim();
    if (!hasArDesc && !hasEnDesc) {
      return NextResponse.json(
        { error: 'At least one description (Arabic or English) is required' },
        { status: 400 }
      );
    }

    // Validate entryDate
    if (!body.entryDate) {
      return NextResponse.json(
        { error: 'Entry date is required' },
        { status: 400 }
      );
    }

    const entryDate = new Date(body.entryDate);
    if (isNaN(entryDate.getTime())) {
      return NextResponse.json(
        { error: 'Invalid entry date' },
        { status: 400 }
      );
    }

    // Validate lines
    if (!Array.isArray(body.lines) || body.lines.length === 0) {
      return NextResponse.json(
        { error: 'At least one journal entry line is required' },
        { status: 400 }
      );
    }

    // Validate each line
    for (let i = 0; i < body.lines.length; i++) {
      const line = body.lines[i];
      if (!line || typeof line !== 'object' || Array.isArray(line)) {
        return NextResponse.json(
          { error: `Line ${i + 1}: line must be an object` },
          { status: 400 }
        );
      }

      if (!line.accountId || typeof line.accountId !== 'string' || !line.accountId.trim()) {
        return NextResponse.json(
          { error: `Line ${i + 1}: accountId is required` },
          { status: 400 }
        );
      }

      if (!isValidJournalAmount(line.debit) || !isValidJournalAmount(line.credit)) {
        return NextResponse.json(
          { error: `Line ${i + 1}: debit and credit must be finite numeric amounts` },
          { status: 400 }
        );
      }

      const debit = Number(line.debit ?? 0);
      const credit = Number(line.credit ?? 0);

      if (debit < 0 || credit < 0) {
        return NextResponse.json(
          { error: `Line ${i + 1}: debit and credit must be non-negative` },
          { status: 400 }
        );
      }

      if (debit > 0 && credit > 0) {
        return NextResponse.json(
          { error: `Line ${i + 1}: a line cannot have both debit and credit` },
          { status: 400 }
        );
      }

      if (debit === 0 && credit === 0) {
        return NextResponse.json(
          { error: `Line ${i + 1}: a line must have either debit or credit` },
          { status: 400 }
        );
      }
    }

    // Validate: total debits must equal total credits
    const totalDebits = body.lines.reduce(
      (sum: number, line: { debit?: number | string; credit?: number | string }) => sum + (Number(line.debit) || 0),
      0
    );
    const totalCredits = body.lines.reduce(
      (sum: number, line: { debit?: number | string; credit?: number | string }) => sum + (Number(line.credit) || 0),
      0
    );

    // Use a small epsilon for floating point comparison
    if (Math.abs(totalDebits - totalCredits) > 0.001) {
      return NextResponse.json(
        {
          error: `Total debits (${totalDebits.toFixed(2)}) must equal total credits (${totalCredits.toFixed(2)})`,
        },
        { status: 400 }
      );
    }

    // Verify all account IDs exist
    const accountIds = body.lines.map((line: { accountId: string }) => line.accountId);
    const accounts = await db.ledgerAccount.findMany({
      where: { id: { in: accountIds } },
      select: { id: true, isActive: true },
    });

    const foundIds = new Set(accounts.map((a) => a.id));
    const missingIds = accountIds.filter((id: string) => !foundIds.has(id));
    if (missingIds.length > 0) {
      return NextResponse.json(
        { error: `Account(s) not found: ${missingIds.join(', ')}` },
        { status: 400 }
      );
    }

    const inactiveIds = [...new Set(accountIds.filter((id: string) =>
      accounts.some((account) => account.id === id && !account.isActive)
    ))];
    if (inactiveIds.length > 0) {
      return NextResponse.json(
        { error: `Inactive ledger account(s) cannot be used: ${inactiveIds.join(', ')}`, code: 'JOURNAL_ACCOUNT_INACTIVE' },
        { status: 409 }
      );
    }

    // Retry only a concurrent collision on the unique generated entryNumber.
    const createdBy = (await getAdminActorId(request)) || null;
    let entry: Awaited<ReturnType<typeof db.journalEntry.create>> | null = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      const entryNumber = await generateEntryNumber();
      try {
        entry = await db.$transaction(async (tx) => {
          const createdEntry = await tx.journalEntry.create({
          data: {
            entryNumber,
            descriptionAr: hasArDesc ? body.descriptionAr.trim() : null,
            descriptionEn: hasEnDesc ? body.descriptionEn.trim() : null,
            reference: body.reference?.trim() || null,
            entryDate,
            status: 'draft',
            createdBy,
            lines: {
              create: body.lines.map((line: { accountId: string; debit?: number | string; credit?: number | string; description?: string }) => ({
                accountId: line.accountId,
                debit: Number(line.debit) || 0,
                credit: Number(line.credit) || 0,
                description: line.description?.trim() || null,
              })),
            },
          },
          include: {
            lines: {
              include: {
                account: {
                  select: {
                    id: true,
                    code: true,
                    nameAr: true,
                    nameEn: true,
                    type: true,
                  },
                },
              },
            },
          },
          });
          await tx.auditLog.create({
            data: {
              userId: createdBy,
              action: 'CREATE',
              entity: 'JournalEntry',
              entityId: createdEntry.id,
              details: `Created journal entry: ${entryNumber} — ${totalDebits.toFixed(2)} LYD (${body.lines.length} lines)`,
            },
          });
          return createdEntry;
        });
        break;
      } catch (error) {
        if (!isJournalEntryNumberConflict(error) || attempt === 2) throw error;
      }
    }

    if (!entry) {
      throw new Error('JOURNAL_ENTRY_NUMBER_RETRY_EXHAUSTED');
    }

    return NextResponse.json(serializeDecimal(entry), { status: 201 });
  } catch (error) {
    console.error('[ADMIN_JOURNAL_POST]', error);
    return NextResponse.json(
      { error: 'Failed to create journal entry' },
      { status: 500 }
    );
  }
}

// ─── PATCH: Update a journal entry ───
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { id, ...fields } = body;

    if (!id) {
      return NextResponse.json(
        { error: 'Journal entry ID is required' },
        { status: 400 }
      );
    }

    // Check entry exists
    const existing = await db.journalEntry.findUnique({
      where: { id },
      include: { lines: true },
    });

    if (!existing) {
      return NextResponse.json(
        { error: 'Journal entry not found' },
        { status: 404 }
      );
    }

    // Build update data from allowed fields
    const updateData: Record<string, unknown> = {};

    // Handle status transitions
    if (fields.status !== undefined) {
      const newStatus = fields.status;
      const validStatuses = ['draft', 'posted', 'voided'];

      if (!validStatuses.includes(newStatus)) {
        return NextResponse.json(
          { error: 'Status must be one of: draft, posted, voided' },
          { status: 400 }
        );
      }

      // Validate status transitions
      const currentStatus = existing.status;

      // draft → posted: allowed
      // posted → voided: allowed
      // All other transitions are not allowed
      if (currentStatus === 'draft' && newStatus === 'posted') {
        updateData.status = 'posted';
      } else if (currentStatus === 'posted' && newStatus === 'voided') {
        updateData.status = 'voided';
      } else if (currentStatus === newStatus) {
        // No change — ignore
      } else {
        const allowed = currentStatus === 'draft'
          ? '"posted"'
          : currentStatus === 'posted'
          ? '"voided"'
          : 'none (entry is voided)';
        return NextResponse.json(
          { error: `Cannot change status from "${currentStatus}" to "${newStatus}". Allowed transition: ${allowed}` },
          { status: 400 }
        );
      }
    }

    // Handle description updates
    if (fields.descriptionAr !== undefined) {
      updateData.descriptionAr = typeof fields.descriptionAr === 'string' ? fields.descriptionAr.trim() : null;
    }
    if (fields.descriptionEn !== undefined) {
      updateData.descriptionEn = typeof fields.descriptionEn === 'string' ? fields.descriptionEn.trim() : null;
    }

    // Handle reference update
    if (fields.reference !== undefined) {
      updateData.reference = typeof fields.reference === 'string' ? fields.reference.trim() : null;
    }

    // If status is changing to "posted", update ledger account balances
    if (updateData.status === 'posted') {
      // Keep the status transition, balance updates, and audit record atomic.
      const userId = await getAdminActorId(request);
      const result = await db.$transaction(async (tx) => {
        // Compare-and-set draft → posted before touching any balances.
        const claim = await tx.journalEntry.updateMany({
          where: { id, status: 'draft' },
          data: updateData,
        });
        if (claim.count !== 1) {
          throw new Error('JOURNAL_ENTRY_STATE_CONFLICT');
        }

        const entry = await tx.journalEntry.findUnique({
          where: { id },
          include: {
            lines: {
              include: {
                account: {
                  select: {
                    id: true,
                    code: true,
                    nameAr: true,
                    nameEn: true,
                    type: true,
                    isActive: true,
                  },
                },
              },
            },
          },
        });
        if (!entry) throw new Error('JOURNAL_ENTRY_NOT_FOUND');

        // Update balances from the transaction's own snapshot. Inactive accounts
        // cannot be posted to, even if they were deactivated after draft creation.
        for (const line of entry.lines) {
          const account = line.account;
          if (!account || !account.isActive) {
            throw new Error('JOURNAL_ACCOUNT_INACTIVE');
          }

          const debitAmount = Number(line.debit);
          const creditAmount = Number(line.credit);

          // For asset and expense: debit increases balance, credit decreases
          // For liability, equity, revenue: credit increases balance, debit decreases
          let balanceChange = 0;
          if (account.type === 'asset' || account.type === 'expense') {
            balanceChange = debitAmount - creditAmount;
          } else {
            // liability, equity, revenue
            balanceChange = creditAmount - debitAmount;
          }

          const balanceUpdate = await tx.ledgerAccount.updateMany({
            where: { id: line.accountId, isActive: true },
            data: { balance: { increment: balanceChange } },
          });
          if (balanceUpdate.count !== 1) {
            throw new Error('JOURNAL_ACCOUNT_INACTIVE');
          }
        }

        await tx.auditLog.create({
          data: {
            userId,
            action: 'UPDATE',
            entity: 'JournalEntry',
            entityId: id,
            details: `Posted journal entry: ${existing.entryNumber} — balances updated for ${existing.lines.length} accounts`,
          },
        });
        return entry;
      });

      return NextResponse.json(serializeDecimal(result));
    }

    // If status is changing to "voided", reverse the ledger account balances
    if (updateData.status === 'voided') {
      // Keep the status transition, balance reversal, and audit record atomic.
      const userId = await getAdminActorId(request);
      const result = await db.$transaction(async (tx) => {
        // Compare-and-set posted → voided before reversing balances.
        const claim = await tx.journalEntry.updateMany({
          where: { id, status: 'posted' },
          data: updateData,
        });
        if (claim.count !== 1) {
          throw new Error('JOURNAL_ENTRY_STATE_CONFLICT');
        }

        const entry = await tx.journalEntry.findUnique({
          where: { id },
          include: {
            lines: {
              include: {
                account: {
                  select: {
                    id: true,
                    code: true,
                    nameAr: true,
                    nameEn: true,
                    type: true,
                  },
                },
              },
            },
          },
        });
        if (!entry) throw new Error('JOURNAL_ENTRY_NOT_FOUND');

        // Reverse the exact account balances used by the posted entry.
        for (const line of entry.lines) {
          const account = line.account;
          if (!account) throw new Error('JOURNAL_ACCOUNT_NOT_FOUND');

          const debitAmount = Number(line.debit);
          const creditAmount = Number(line.credit);

          // Reverse the effect: opposite of posting
          let balanceChange = 0;
          if (account.type === 'asset' || account.type === 'expense') {
            balanceChange = -(debitAmount - creditAmount); // reverse
          } else {
            balanceChange = -(creditAmount - debitAmount); // reverse
          }

          await tx.ledgerAccount.update({
            where: { id: line.accountId },
            data: { balance: { increment: balanceChange } },
          });
        }

        await tx.auditLog.create({
          data: {
            userId,
            action: 'UPDATE',
            entity: 'JournalEntry',
            entityId: id,
            details: `Voided journal entry: ${existing.entryNumber} — balances reversed for ${existing.lines.length} accounts`,
          },
        });
        return entry;
      });

      return NextResponse.json(serializeDecimal(result));
    }

    // Simple update (no status change to posted/voided)
    if (Object.keys(updateData).length === 0) {
      return NextResponse.json(
        { error: 'No fields to update' },
        { status: 400 }
      );
    }

    const userId = await getAdminActorId(request);
    const changedFields = Object.keys(updateData).join(', ');
    const entry = await db.$transaction(async (tx) => {
      const claim = await tx.journalEntry.updateMany({
        where: { id, status: existing.status },
        data: updateData,
      });
      if (claim.count !== 1) {
        throw new Error('JOURNAL_ENTRY_STATE_CONFLICT');
      }

      const updatedEntry = await tx.journalEntry.findUnique({
        where: { id },
        include: {
          lines: {
            include: {
              account: {
                select: {
                  id: true,
                  code: true,
                  nameAr: true,
                  nameEn: true,
                  type: true,
                },
              },
            },
          },
        },
      });
      if (!updatedEntry) throw new Error('JOURNAL_ENTRY_NOT_FOUND');

      await tx.auditLog.create({
        data: {
          userId,
          action: 'UPDATE',
          entity: 'JournalEntry',
          entityId: id,
          details: `Updated journal entry: ${existing.entryNumber} — changed: ${changedFields}`,
        },
      });
      return updatedEntry;
    });

    return NextResponse.json(serializeDecimal(entry));
  } catch (error) {
    if (error instanceof Error && error.message === 'JOURNAL_ACCOUNT_INACTIVE') {
      return NextResponse.json(
        { error: 'لا يمكن ترحيل القيد لوجود حساب محاسبي غير نشط.', code: 'JOURNAL_ACCOUNT_INACTIVE' },
        { status: 409 }
      );
    }
    if (error instanceof Error && error.message === 'JOURNAL_ENTRY_STATE_CONFLICT') {
      return NextResponse.json(
        { error: 'تغيرت حالة القيد بواسطة عملية أخرى؛ لم تُكرر حركة الأرصدة.', code: 'JOURNAL_ENTRY_STATE_CONFLICT' },
        { status: 409 }
      );
    }
    console.error('[ADMIN_JOURNAL_PATCH]', error);
    return NextResponse.json(
      { error: 'Failed to update journal entry' },
      { status: 500 }
    );
  }
}

// ─── DELETE: Delete a journal entry (only draft entries can be deleted) ───
export async function DELETE(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { id } = body;

    if (!id) {
      return NextResponse.json(
        { error: 'Journal entry ID is required' },
        { status: 400 }
      );
    }

    // Check entry exists
    const existing = await db.journalEntry.findUnique({
      where: { id },
      include: { lines: true },
    });

    if (!existing) {
      return NextResponse.json(
        { error: 'Journal entry not found' },
        { status: 404 }
      );
    }

    // Only draft entries can be deleted
    if (existing.status !== 'draft') {
      return NextResponse.json(
        { error: 'Only draft entries can be deleted. Void posted entries instead.' },
        { status: 400 }
      );
    }

    // Delete entry and record the audit event atomically.
    const userId = await getAdminActorId(request);
    await db.$transaction(async (tx) => {
      const deletion = await tx.journalEntry.deleteMany({
        where: { id, status: 'draft' },
      });
      if (deletion.count !== 1) {
        throw new Error('JOURNAL_ENTRY_STATE_CONFLICT');
      }

      await tx.auditLog.create({
        data: {
          userId,
          action: 'DELETE',
          entity: 'JournalEntry',
          entityId: id,
          details: `Deleted draft journal entry: ${existing.entryNumber}`,
        },
      });
    });

    return NextResponse.json({ success: true, id });
  } catch (error) {
    if (error instanceof Error && error.message === 'JOURNAL_ENTRY_STATE_CONFLICT') {
      return NextResponse.json(
        { error: 'تغيرت حالة القيد بواسطة عملية أخرى؛ لم يُحذف القيد.', code: 'JOURNAL_ENTRY_STATE_CONFLICT' },
        { status: 409 }
      );
    }
    console.error('[ADMIN_JOURNAL_DELETE]', error);
    return NextResponse.json(
      { error: 'Failed to delete journal entry' },
      { status: 500 }
    );
  }
}
