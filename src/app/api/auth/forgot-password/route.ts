import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import bcrypt from 'bcryptjs'
import { createResalaPin } from '@/lib/resala/client'
import { normalizePhone, getPhoneVariants } from '@/lib/phone-utils'

export const dynamic = "force-dynamic";

type UserRecord = NonNullable<Awaited<ReturnType<typeof db.user.findUnique>>>;

// ─── In-memory rate limiter: max 3 sends per phone per minute ──────────
const sendAttempts = new Map<string, { count: number; resetAt: number }>()

function isRateLimited(key: string): boolean {
  const now = Date.now()
  const attempt = sendAttempts.get(key)
  if (!attempt || now > attempt.resetAt) {
    sendAttempts.set(key, { count: 1, resetAt: now + 60 * 1000 })
    return false
  }
  if (attempt.count >= 3) return true
  attempt.count++
  return false
}

// ─── Verify/reset attempt limiter: max 5 code guesses per phone per 10 min ──
// Prevents brute-forcing the 6-digit OTP through the verify/reset actions
// (the send limiter above only throttles outgoing codes, not guesses).
const verifyAttempts = new Map<string, { count: number; resetAt: number }>()
const MAX_VERIFY_ATTEMPTS = 5
const VERIFY_WINDOW_MS = 10 * 60 * 1000

/** Returns true if the attempt is allowed; false once the phone is locked out. */
function consumeVerifyAttempt(phone: string): boolean {
  const now = Date.now()
  const attempt = verifyAttempts.get(phone)
  if (!attempt || now > attempt.resetAt) {
    verifyAttempts.set(phone, { count: 1, resetAt: now + VERIFY_WINDOW_MS })
    return true
  }
  if (attempt.count >= MAX_VERIFY_ATTEMPTS) return false
  attempt.count++
  return true
}

function clearVerifyAttempts(phone: string) {
  verifyAttempts.delete(phone)
}

// ═══════════════════════════════════════════════════════════════════════
// POST /api/auth/forgot-password
//
// Actions:
//   1. { action: 'send', phone }           → Generate & store OTP, return code (demo)
//   2. { action: 'verify', phone, code }   → Verify OTP, mark as verified
//   3. { action: 'reset', phone, code, newPassword } → Verify + reset password
// ═══════════════════════════════════════════════════════════════════════

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { action, phone, code, newPassword } = body

    // ─── Action: Send OTP ──────────────────────────────────────────────
    if (action === 'send') {
      if (typeof phone !== 'string' || phone.trim().length === 0) {
        return NextResponse.json(
          { success: false, error: 'Phone number is required' },
          { status: 400 }
        )
      }

      const normalizedPhone = normalizePhone(phone.trim())
      if (/^\+2189[1-4]\d{7}$/.test(normalizedPhone) === false) {
        return NextResponse.json(
          { success: false, error: 'Invalid Libyan mobile number' },
          { status: 400 }
        )
      }

      // Apply throttling before account lookup so the endpoint does not reveal
      // whether a phone number belongs to a registered customer.
      if (isRateLimited(normalizedPhone)) {
        return NextResponse.json(
          { success: false, error: 'Too many attempts. Please try again later.' },
          { status: 429 }
        )
      }

      // Match both canonical and legacy Libyan phone formats, consistent with login.
      const phoneVariants = getPhoneVariants(normalizedPhone)
      let existingUser: UserRecord | null = null
      for (const variant of phoneVariants) {
        existingUser = await db.user.findUnique({ where: { phone: variant } })
        if (existingUser) break
      }

      if (!existingUser) {
        // Keep the response indistinguishable from a successful send request.
        return NextResponse.json({
          success: true,
          message: 'If an account exists for this number, a verification code will be sent.',
        })
      }

      // Use the same public response for unknown accounts and provider/storage failures.
      // This avoids an account-existence signal through Resala's availability.
      // Never retry automatically: a timeout may occur after SMS delivery.
      try {
        const sent = await createResalaPin(normalizedPhone, { serviceName: 'nabdh-password-reset' });
        const hashedPin = await bcrypt.hash(sent.pin, 10);
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

        const newOtpRecord = await db.oTPVerification.create({
          data: {
            phone: normalizedPhone,
            code: hashedPin,
            verified: false,
            expiresAt,
          },
        });
        await db.oTPVerification.deleteMany({
          where: {
            phone: { in: phoneVariants },
            verified: false,
            id: { not: newOtpRecord.id },
          },
        });
      } catch (error) {
        // Operational logs must not include the PIN, token, or phone number.
        console.error('[OTP] Resala delivery or OTP persistence failed; automatic retry suppressed', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
        });
      }

      return NextResponse.json({
        success: true,
        message: 'If an account exists for this number, a verification code will be sent.',
      })
    }

    // ─── Action: Verify OTP ────────────────────────────────────────────
    if (action === 'verify') {
      if (typeof phone !== 'string' || typeof code !== 'string' || !phone.trim() || !code) {
        return NextResponse.json(
          { success: false, error: 'Phone and code are required' },
          { status: 400 }
        )
      }

      const normalizedPhone = normalizePhone(phone.trim())

      if (!consumeVerifyAttempt(normalizedPhone)) {
        // Lockout reached: invalidate all outstanding OTPs for this phone
        await db.oTPVerification.deleteMany({ where: { phone: { in: getPhoneVariants(normalizedPhone) } } })
        return NextResponse.json(
          { success: false, error: 'Too many attempts. Please request a new code later.' },
          { status: 429 }
        )
      }

      if (typeof code !== 'string' || !/^\d{4,10}$/.test(code)) {
        return NextResponse.json(
          { success: false, error: 'Invalid or expired verification code' },
          { status: 401 }
        )
      }

      const candidates = await db.oTPVerification.findMany({
        where: {
          phone: { in: getPhoneVariants(normalizedPhone) },
          expiresAt: { gt: new Date() },
          OR: [
            { verified: false },
            { verified: true, createdAt: { gt: new Date(Date.now() - 10 * 60 * 1000) } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      })
      let otpRecord: (typeof candidates)[number] | null = null;
      for (const candidate of candidates) {
        // bcrypt hashes are used for all newly issued PINs. The equality branch
        // permits short-lived legacy records created before this deployment.
        const matches = candidate.code.startsWith('$2')
          ? await bcrypt.compare(code, candidate.code)
          : code === candidate.code;
        if (matches) { otpRecord = candidate; break; }
      }

      if (!otpRecord) {
        return NextResponse.json(
          { success: false, error: 'Invalid or expired verification code' },
          { status: 401 }
        )
      }

      // Mark as verified (idempotent)
      if (!otpRecord.verified) {
        await db.oTPVerification.update({
          where: { id: otpRecord.id },
          data: { verified: true },
        })
      }

      clearVerifyAttempts(normalizedPhone)

      return NextResponse.json({
        success: true,
        message: 'Code verified successfully',
      })
    }

    // ─── Action: Reset Password ────────────────────────────────────────
    if (action === 'reset') {
      if (typeof phone !== 'string' || typeof code !== 'string' || typeof newPassword !== 'string' || !phone.trim() || !code || !newPassword) {
        return NextResponse.json(
          { success: false, error: 'Phone, code, and new password are required' },
          { status: 400 }
        )
      }

      if (newPassword.length < 6) {
        return NextResponse.json(
          { success: false, error: 'Password must be at least 6 characters' },
          { status: 400 }
        )
      }

      const normalizedPhone = normalizePhone(phone.trim())

      if (!consumeVerifyAttempt(normalizedPhone)) {
        await db.oTPVerification.deleteMany({ where: { phone: { in: getPhoneVariants(normalizedPhone) } } })
        return NextResponse.json(
          { success: false, error: 'Too many attempts. Please request a new code later.' },
          { status: 429 }
        )
      }

      if (typeof code !== 'string' || !/^\d{4,10}$/.test(code)) {
        return NextResponse.json(
          { success: false, error: 'Verification required. Please verify your code first.' },
          { status: 401 }
        )
      }

      // Check the submitted PIN against recent verified hashes; do not query by
      // plaintext PIN because newly stored OTP values are bcrypt hashes.
      const resetCandidates = await db.oTPVerification.findMany({
        where: {
          phone: { in: getPhoneVariants(normalizedPhone) },
          verified: true,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      })
      let otpRecord: (typeof resetCandidates)[number] | null = null;
      for (const candidate of resetCandidates) {
        const matches = candidate.code.startsWith('$2')
          ? await bcrypt.compare(code, candidate.code)
          : code === candidate.code;
        if (matches) { otpRecord = candidate; break; }
      }

      if (!otpRecord) {
        return NextResponse.json(
          { success: false, error: 'Verification required. Please verify your code first.' },
          { status: 401 }
        )
      }

      // Resolve the account using canonical and legacy phone representations.
      let user: UserRecord | null = null
      for (const variant of getPhoneVariants(normalizedPhone)) {
        user = await db.user.findUnique({ where: { phone: variant } })
        if (user) break
      }
      if (!user) {
        return NextResponse.json(
          { success: false, error: 'No account found with this phone number' },
          { status: 404 }
        )
      }

      // Hash new password
      const salt = await bcrypt.genSalt(10)
      const passwordHash = await bcrypt.hash(newPassword, salt)

      // Consume the verified OTP and update the password atomically. A
      // concurrent reset using the same code must lose the conditional delete.
      await db.$transaction(async (tx) => {
        const consumed = await tx.oTPVerification.deleteMany({
          where: {
            id: otpRecord.id,
            phone: otpRecord.phone,
            code: otpRecord.code,
            verified: true,
            expiresAt: { gt: new Date() },
          },
        })
        if (consumed.count !== 1) throw new Error('OTP_RESET_ALREADY_USED')

        await tx.user.update({
          where: { id: user.id },
          data: { passwordHash },
        })
      })

      clearVerifyAttempts(normalizedPhone)

      return NextResponse.json({
        success: true,
        message: 'Password reset successfully',
      })
    }

    return NextResponse.json(
      { success: false, error: 'Invalid action. Use: send, verify, or reset' },
      { status: 400 }
    )
  } catch (error) {
    if (error instanceof Error && error.message === 'OTP_RESET_ALREADY_USED') {
      return NextResponse.json(
        { success: false, error: 'رمز التحقق استُخدم بالفعل أو انتهت صلاحيته', code: 'OTP_RESET_ALREADY_USED' },
        { status: 409 }
      )
    }
    console.error('Error in forgot-password:', error)
    return NextResponse.json(
      { success: false, error: 'An error occurred. Please try again.' },
      { status: 500 }
    )
  }
}
