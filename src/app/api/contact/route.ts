import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getSessionUser, requireAdmin } from '@/lib/auth-utils';
import { checkRateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

const categoryMap: Record<string, string> = {
  'contact.categoryGeneral': 'general',
  'contact.categoryOrder': 'order',
  'contact.categoryComplaint': 'complaint',
  'contact.categorySuggestion': 'suggestion',
  'contact.categoryTechnical': 'technical',
  'contact.categoryReturn': 'return',
};

export async function POST(request: NextRequest) {
  const rateLimitResponse = checkRateLimit(request, { limit: 5, windowMs: 15 * 60 * 1000 });
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const { name, phone, email, category, subject, message } = body as Record<string, unknown>;
    if (
      typeof name !== 'string' || !name.trim()
      || typeof phone !== 'string' || !phone.trim()
      || typeof message !== 'string' || !message.trim()
    ) {
      return NextResponse.json(
        { error: 'Name, phone, and message are required' },
        { status: 400 }
      );
    }

    const cleanName = name.trim();
    const cleanPhone = phone.trim();
    const cleanMessage = message.trim();
    const cleanEmail = typeof email === 'string' ? email.trim() : '';
    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    const categoryKey = typeof category === 'string' ? category : '';

    if (
      cleanName.length > 200
      || cleanPhone.length > 30
      || cleanMessage.length > 5000
      || cleanEmail.length > 320
      || cleanSubject.length > 200
    ) {
      return NextResponse.json({ error: 'Field length exceeded' }, { status: 400 });
    }

    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }

    const sessionUser = await getSessionUser(request);

    await db.contactMessage.create({
      data: {
        name: cleanName,
        phone: cleanPhone,
        email: cleanEmail || null,
        category: categoryMap[categoryKey] || 'general',
        subject: cleanSubject || null,
        message: cleanMessage,
        // Never trust a userId supplied by an unauthenticated contact form.
        userId: sessionUser?.userId || null,
      },
    });

    return NextResponse.json(
      { success: true, message: 'Contact form submitted successfully' },
      { status: 201 }
    );
  } catch (error) {
    console.error('[CONTACT_POST]', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// Contact messages contain customer names, phone numbers, and email addresses.
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const category = searchParams.get('category');

    const where: { status?: string; category?: string } = {};
    if (status) where.status = status;
    if (category) where.category = category;

    const [messages, total, newCount] = await Promise.all([
      db.contactMessage.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      db.contactMessage.count({ where }),
      db.contactMessage.count({ where: { status: 'new' } }),
    ]);

    return NextResponse.json({ messages, total, newCount });
  } catch (error) {
    console.error('[CONTACT_GET]', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
