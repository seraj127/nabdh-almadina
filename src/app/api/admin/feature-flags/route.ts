import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const flags = await db.featureFlag.findMany({ orderBy: { key: 'asc' } });
    return NextResponse.json({
      flags: flags.map((flag) => ({
        id: flag.id,
        key: flag.key,
        value: flag.value,
        description: flag.description,
        updatedAt: flag.updatedAt.toISOString(),
      })),
    });
  } catch (error) {
    console.error('[ADMIN_FEATURE_FLAGS_GET]', error);
    return NextResponse.json({ error: 'Failed to fetch feature flags' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'A valid feature flag object is required' }, { status: 400 });
    }

    const { key, value, description } = body as {
      key?: unknown;
      value?: unknown;
      description?: unknown;
    };

    if (
      typeof key !== 'string' ||
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/.test(key) ||
      typeof value !== 'boolean' ||
      (description !== undefined && description !== null && typeof description !== 'string')
    ) {
      return NextResponse.json(
        { error: 'key must be a valid identifier, value must be boolean, and description must be text or null' },
        { status: 400 }
      );
    }

    const userId = await getAdminActorId(request);
    const flag = await db.$transaction(async (tx) => {
      const updated = await tx.featureFlag.upsert({
        where: { key },
        update: {
          value,
          ...(description !== undefined ? { description } : {}),
        },
        create: {
          key,
          value,
          description: description ?? null,
        },
      });

      await tx.auditLog.create({
        data: {
          userId,
          action: 'UPDATE_FEATURE_FLAG',
          entity: 'FeatureFlag',
          entityId: updated.id,
          details: `Updated feature flag "${key}" to ${value}`,
        },
      });

      return updated;
    });

    return NextResponse.json({
      flag: {
        id: flag.id,
        key: flag.key,
        value: flag.value,
        description: flag.description,
        updatedAt: flag.updatedAt.toISOString(),
      },
    });
  } catch (error) {
    console.error('[ADMIN_FEATURE_FLAGS_PATCH]', error);
    return NextResponse.json({ error: 'Failed to update feature flag' }, { status: 500 });
  }
}
