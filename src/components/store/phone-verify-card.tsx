'use client';

/**
 * بطاقة توثيق رقم الهاتف — صفحة الحساب.
 *
 * المسار: POST /api/otp/request (purpose=phone_verify) ثم POST /api/otp/verify.
 * التهدئة 60 ثانية بين الطلبات مع عدّاد تنازلي مرئي.
 * لا يُعرض الرمز في الواجهة أبداً — يصل عبر SMS (أو صندوق المحاكاة محلياً).
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { motion } from 'framer-motion';
import {
  Smartphone, ShieldCheck, Loader2, CheckCircle2, XCircle,
  RefreshCw, KeyRound, BadgeCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';

interface PhoneVerifyCardProps {
  phone: string;
  initialVerified: boolean;
  isAr: boolean;
}

type Phase = 'idle' | 'sending' | 'sent' | 'verifying' | 'done';

export function PhoneVerifyCard({ phone, initialVerified, isAr }: PhoneVerifyCardProps) {
  const [verified, setVerified] = useState(initialVerified);
  const [phase, setPhase] = useState<Phase>(initialVerified ? 'done' : 'idle');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [remainAttempts, setRemainAttempts] = useState<number | null>(null);
  const cooldownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (cooldown > 0) {
      cooldownRef.current = setInterval(() => {
        setCooldown((c) => (c <= 1 ? 0 : c - 1));
      }, 1000);
    }
    return () => {
      if (cooldownRef.current) clearInterval(cooldownRef.current);
    };
  }, [cooldown]);

  const requestCode = useCallback(async () => {
    setError(null);
    setRemainAttempts(null);
    setPhase('sending');
    try {
      const res = await fetch('/api/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, purpose: 'phone_verify' }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setError(json.error || (isAr ? 'تعذر إرسال الرمز' : 'Failed to send code'));
        setPhase('idle');
        if (json.retryAfterSec) setCooldown(Number(json.retryAfterSec) || 60);
        return;
      }
      setPhase('sent');
      setCooldown(60);
    } catch {
      setError(isAr ? 'تعذر الاتصال بالخادم' : 'Unable to connect to server');
      setPhase('idle');
    }
  }, [phone, isAr]);

  const submitCode = useCallback(async () => {
    const digits = code.replace(/\D/g, '');
    if (digits.length < 4) {
      setError(isAr ? 'أدخل الرمز المرسل إلى هاتفك' : 'Enter the code sent to your phone');
      return;
    }
    setError(null);
    setPhase('verifying');
    try {
      const res = await fetch('/api/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, code: digits, purpose: 'phone_verify' }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setError(json.error || (isAr ? 'الرمز غير صحيح' : 'Invalid code'));
        if (typeof json.remainingAttempts === 'number') {
          setRemainAttempts(json.remainingAttempts);
        }
        setPhase('sent');
        return;
      }
      setPhase('done');
      setVerified(true);
      setCode('');
    } catch {
      setError(isAr ? 'تعذر الاتصال بالخادم' : 'Unable to connect to server');
      setPhase('sent');
    }
  }, [code, phone, isAr]);

  // ── حالة: موثّق مسبقاً ──
  if (verified && phase === 'done') {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        className="glass-card rounded-2xl p-5 space-y-3"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-sm">{isAr ? 'توثيق رقم الهاتف' : 'Phone Verification'}</h3>
          <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white gap-1">
            <BadgeCheck className="size-3.5" />
            {isAr ? 'موثّق' : 'Verified'}
          </Badge>
        </div>
        <div className="flex items-center gap-3 p-2">
          <CheckCircle2 className="size-4 text-emerald-500 shrink-0" />
          <span className="text-sm text-muted-foreground flex-1">
            {isAr ? 'رقمك موثّق — حسابك موثوق بالكامل.' : 'Your number is verified — your account is fully trusted.'}
          </span>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className="glass-card rounded-2xl p-5 space-y-3"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-sm flex items-center gap-2">
          <Smartphone className="size-4 text-muted-foreground" />
          {isAr ? 'توثيق رقم الهاتف' : 'Phone Verification'}
        </h3>
        <Badge variant="outline" className="text-amber-600 border-amber-600/40 gap-1">
          <ShieldCheck className="size-3.5" />
          {isAr ? 'غير موثّق' : 'Unverified'}
        </Badge>
      </div>

      {/* الخطوة 1: طلب الرمز */}
      {phase === 'idle' || phase === 'sending' ? (
        <div className="space-y-2.5">
          <p className="text-sm text-muted-foreground leading-relaxed">
            {isAr
              ? 'سيرسل رمز تحقق عبر رسالة نصية إلى رقمك المسجّل. لا يُطلب الرمز في أي مكان آخر.'
              : 'A verification code will be sent by SMS to your registered number. Never share it anywhere.'}
          </p>
          <Button
            onClick={requestCode}
            disabled={phase === 'sending' || cooldown > 0}
            className="w-full gap-2"
            size="sm"
          >
            {phase === 'sending' ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <KeyRound className="size-4" />
            )}
            {phase === 'sending'
              ? (isAr ? 'جارٍ الإرسال…' : 'Sending…')
              : cooldown > 0
                ? (isAr ? `إعادة الإرسال بعد ${cooldown} ثانية` : `Resend in ${cooldown}s`)
                : (isAr ? 'إرسال رمز التحقق' : 'Send verification code')}
          </Button>
        </div>
      ) : null}

      {/* الخطوة 2: إدخال الرمز */}
      {phase === 'sent' || phase === 'verifying' ? (
        <div className="space-y-2.5">
          <p className="text-sm text-muted-foreground">
            {isAr ? 'أدخل الرمز المرسل إلى' : 'Enter the code sent to'}{' '}
            <span className="font-medium text-foreground" dir="ltr">{phone}</span>
          </p>
          <Input
            dir="ltr"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={10}
            placeholder="––––––"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 10))}
            onKeyDown={(e) => { if (e.key === 'Enter') submitCode(); }}
            className="text-center text-lg tracking-[0.5em] font-mono h-12"
            aria-label={isAr ? 'رمز التحقق' : 'Verification code'}
          />
          <div className="flex gap-2">
            <Button onClick={submitCode} disabled={phase === 'verifying'} className="flex-1 gap-2" size="sm">
              {phase === 'verifying' ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <ShieldCheck className="size-4" />
              )}
              {phase === 'verifying' ? (isAr ? 'جارٍ التحقق…' : 'Verifying…') : (isAr ? 'تحقق' : 'Verify')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={requestCode}
              disabled={cooldown > 0 || phase === 'verifying'}
              className="gap-1"
            >
              <RefreshCw className="size-3.5" />
              {cooldown > 0 ? `${cooldown}s` : (isAr ? 'إعادة' : 'Resend')}
            </Button>
          </div>
        </div>
      ) : null}

      {remainAttempts !== null && remainAttempts > 0 && !error ? null : null}
      {error ? (
        <div className="flex items-start gap-2 text-destructive text-xs leading-relaxed">
          <XCircle className="size-4 shrink-0 mt-0.5" />
          <span>
            {error}
            {remainAttempts !== null && remainAttempts > 0 && phase === 'sent'
              ? (isAr ? ` — تبقّى ${remainAttempts} محاولات.` : ` — ${remainAttempts} attempts left.`)
              : ''}
          </span>
        </div>
      ) : null}
    </motion.div>
  );
}
