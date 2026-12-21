import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import bcrypt from 'bcryptjs'
import { checkRateLimit } from '@/lib/rate-limit'
import { getPhoneVariants } from '@/lib/auth-utils'
import { createResalaPin, normalizeLibyanMobile } from '@/lib/resala/client'

export const dynamic = 'force-dynamic'

interface RegisterBody {
  action?: 'send-otp' | 'complete'
  name?: string
  phone?: string
  password?: string
  email?: string
  code?: string
}

const OTP_PREFIX = 'register:'
const OTP_TTL_MS = 5 * 60 * 1000

function normalizeRegistrationPhone(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const compact = value.trim().replace(/[\s-]/g, '')
  const international = normalizeLibyanMobile(compact)
  return international ? '+' + international : null
}

function invalidPhone() {
  return NextResponse.json(
    { success: false, error: 'Invalid Libyan mobile number. Use 091/092/093/094 format.' },
    { status: 400 }
  )
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json() as RegisterBody
    const action = body.action

    if (action !== 'send-otp' && action !== 'complete') {
      return NextResponse.json(
        { success: false, error: 'A registration verification action is required.' },
        { status: 400 }
      )
    }

    const rateLimitError = checkRateLimit(
      request,
      action === 'send-otp'
        ? { limit: 3, windowMs: 60 * 60 * 1000 }
        : { limit: 6, windowMs: 10 * 60 * 1000 }
    )
    if (rateLimitError) return rateLimitError

    const normalizedPhone = normalizeRegistrationPhone(body.phone)
    if (!normalizedPhone) return invalidPhone()
    const phoneVariants = getPhoneVariants(normalizedPhone)

    if (action === 'send-otp') {
      // Do not send registration codes to numbers already attached to an account.
      for (const variant of phoneVariants) {
        const existing = await db.user.findUnique({ where: { phone: variant }, select: { id: true } })
        if (existing) {
          // Keep registration responses indistinguishable so this endpoint cannot
          // be used to enumerate customer phone numbers.
          return NextResponse.json({
            success: true,
            message: 'A verification code has been sent if the number can receive SMS.',
          })
        }
      }

      try {
        const sent = await createResalaPin(normalizedPhone, { serviceName: 'nabdh-registration', length: 6 })
        const hashedPin = await bcrypt.hash(sent.pin, 10)
        const expiresAt = new Date(Date.now() + OTP_TTL_MS)

        const newOtp = await db.oTPVerification.create({
          data: {
            phone: normalizedPhone,
            code: OTP_PREFIX + hashedPin,
            verified: false,
            expiresAt,
          },
        })

        // Remove only previous pending registration codes; password-reset OTPs remain isolated.
        await db.oTPVerification.deleteMany({
          where: {
            phone: { in: phoneVariants },
            code: { startsWith: OTP_PREFIX },
            verified: false,
            id: { not: newOtp.id },
          },
        }).catch((error: unknown) => {
          // The newly issued OTP remains usable even if stale-record cleanup fails.
          console.error('[Registration OTP] stale code cleanup failed', {
            errorType: error instanceof Error ? error.name : 'UnknownError',
          })
        })

        return NextResponse.json({
          success: true,
          message: 'A verification code has been sent if the number can receive SMS.',
        })
      } catch (error) {
        // Never log the PIN, API key, or full destination number.
        console.error('[Registration OTP] Resala send or persistence failed', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
        })
        return NextResponse.json(
          { success: false, error: 'SMS verification is temporarily unavailable. Please try again later.' },
          { status: 503 }
        )
      }
    }

    if (typeof body.name !== 'string' || body.name.trim().length < 3) {
      return NextResponse.json({ success: false, error: 'Name must be at least 3 characters long.' }, { status: 400 })
    }
    if (typeof body.password !== 'string' || body.password.length < 6) {
      return NextResponse.json({ success: false, error: 'Password must be at least 6 characters long.' }, { status: 400 })
    }
    if (body.email !== undefined && body.email !== null && (
      typeof body.email !== 'string' ||
      (body.email.trim() !== '' && !/^[^\s@]+@[^\s@]+$/.test(body.email.trim()))
    )) {
      return NextResponse.json({ success: false, error: 'Invalid email address.' }, { status: 400 })
    }
    if (typeof body.code !== 'string' || !/^\d{4,10}$/.test(body.code)) {
      return NextResponse.json({ success: false, error: 'A valid SMS verification code is required.' }, { status: 400 })
    }

    // Hash before the transaction; the OTP itself is never persisted in plaintext.
    const passwordHash = await bcrypt.hash(body.password, 10)
    const candidates = await db.oTPVerification.findMany({
      where: {
        phone: { in: phoneVariants },
        code: { startsWith: OTP_PREFIX },
        verified: false,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
    })

    let matchingOtp: (typeof candidates)[number] | null = null
    for (const candidate of candidates) {
      if (await bcrypt.compare(body.code, candidate.code.slice(OTP_PREFIX.length))) {
        matchingOtp = candidate
        break
      }
    }

    if (!matchingOtp) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired verification code.' },
        { status: 401 }
      )
    }

    const user = await db.$transaction(async (tx) => {
      // Consume exactly this unexpired registration OTP atomically with account creation.
      const consumed = await tx.oTPVerification.deleteMany({
        where: {
          id: matchingOtp!.id,
          phone: matchingOtp!.phone,
          code: matchingOtp!.code,
          verified: false,
          expiresAt: { gt: new Date() },
        },
      })
      if (consumed.count !== 1) throw new Error('REGISTRATION_OTP_ALREADY_USED')

      for (const variant of phoneVariants) {
        const existing = await tx.user.findUnique({ where: { phone: variant }, select: { id: true } })
        if (existing) throw new Error('REGISTRATION_PHONE_EXISTS')
      }

      return tx.user.create({
        data: {
          name: body.name!.trim(),
          phone: normalizedPhone,
          passwordHash,
          email: typeof body.email === 'string' && body.email.trim() ? body.email.trim() : null,
          role: 'customer',
        },
        select: { id: true, phone: true, name: true, role: true },
      })
    })

    return NextResponse.json({ success: true, user }, { status: 201 })
  } catch (error) {
    if (error instanceof Error && error.message === 'REGISTRATION_OTP_ALREADY_USED') {
      return NextResponse.json({ success: false, error: 'Verification code has already been used or expired.' }, { status: 409 })
    }
    if (error instanceof Error && error.message === 'REGISTRATION_PHONE_EXISTS') {
      return NextResponse.json({ success: false, error: 'Phone number is already registered.' }, { status: 409 })
    }
    // Prisma unique constraints can win a concurrent registration race.
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return NextResponse.json({ success: false, error: 'Phone number is already registered.' }, { status: 409 })
    }
    console.error('Error during registration:', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    })
    return NextResponse.json(
      { success: false, error: 'An error occurred during registration.' },
      { status: 500 }
    )
  }
}
