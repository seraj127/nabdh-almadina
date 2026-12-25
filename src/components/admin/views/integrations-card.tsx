'use client';

/**
 * لوحة حالة التكاملات — الإدارة (قراءة فقط).
 * تجلب GET /api/admin/integrations وتعرض جهوزية: بوابة الدفع، الرسائل
 * القصيرة، وOTP — مع أسماء متغيرات البيئة الناقصة فقط (لا قيم أسرار).
 */

import { useQuery } from '@tanstack/react-query';
import { CreditCard, MessageSquare, KeyRound, CheckCircle2, XCircle, AlertTriangle } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useLanguageStore } from '@/stores/language-store';
import { useAdminAuthStore } from '@/stores/admin-auth-store';
import { COLORS } from '@/components/admin/shared';

interface IntegrationStatus {
  gateway?: string;
  provider?: string;
  mode: string;
  configured: boolean;
  missingEnv: string[];
}

interface IntegrationsResponse {
  payment: IntegrationStatus;
  sms: IntegrationStatus;
  otp: IntegrationStatus;
  smsStats: { sent24h: number; failed24h: number };
  checkedAt: string;
}

function ModeChip({ mode, ok }: { mode: string; ok: boolean }) {
  const color = ok ? COLORS.success : mode === 'disabled' ? COLORS.muted : COLORS.warning;
  return (
    <span
      className="px-2 py-0.5 rounded-full text-[11px] font-bold"
      style={{ backgroundColor: `${color}1A`, color, border: `1px solid ${color}40` }}
    >
      {mode}
    </span>
  );
}

function StatusIcon({ ok }: { ok: boolean }) {
  return ok ? (
    <CheckCircle2 className="h-4 w-4 shrink-0" style={{ color: COLORS.success }} />
  ) : (
    <XCircle className="h-4 w-4 shrink-0" style={{ color: COLORS.danger }} />
  );
}

export function IntegrationsCard() {
  const { language } = useLanguageStore();
  const { authFetch } = useAdminAuthStore();
  const isAr = language === 'ar';

  const { data, isLoading, error } = useQuery<IntegrationsResponse>({
    queryKey: ['admin-integrations'],
    queryFn: () => authFetch('/api/admin/integrations').then((r) => {
      if (!r.ok) throw new Error('failed');
      return r.json();
    }),
    staleTime: 30 * 1000,
  });

  const rows = data ? [
    {
      icon: CreditCard,
      title: isAr ? 'بوابة الدفع (EzonePay)' : 'Payment Gateway (EzonePay)',
      status: data.payment,
    },
    {
      icon: MessageSquare,
      title: isAr ? 'الرسائل القصيرة (Resala)' : 'SMS (Resala)',
      status: data.sms,
    },
    {
      icon: KeyRound,
      title: isAr ? 'رموز التحقق (OTP)' : 'OTP',
      status: data.otp,
    },
  ] : [];

  return (
    <Card
      className="border"
      style={{ backgroundColor: COLORS.surface, borderColor: COLORS.border }}
    >
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2" style={{ color: COLORS.text }}>
          <AlertTriangle className="h-4 w-4" style={{ color: COLORS.warning }} />
          {isAr ? 'حالة التكاملات التجارية' : 'Commerce Integrations'}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading ? (
          <div className="text-sm" style={{ color: COLORS.muted }}>
            {isAr ? 'جارٍ التحميل…' : 'Loading…'}
          </div>
        ) : null}

        {error ? (
          <div className="text-sm" style={{ color: COLORS.danger }}>
            {isAr ? 'تعذر تحميل حالة التكاملات' : 'Failed to load integrations status'}
          </div>
        ) : null}

        {data ? (
          <>
            {rows.map((row) => {
              const Icon = row.icon;
              const st = row.status;
              return (
                <div
                  key={row.title}
                  className="flex items-start gap-3 p-3 rounded-xl"
                  style={{ backgroundColor: COLORS.bg, border: `1px solid ${COLORS.border}` }}
                >
                  <Icon className="h-4 w-4 shrink-0 mt-1" style={{ color: COLORS.muted }} />
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <StatusIcon ok={st.configured} />
                      <span className="text-sm font-semibold" style={{ color: COLORS.text }}>
                        {row.title}
                      </span>
                      <ModeChip mode={st.mode} ok={st.configured} />
                    </div>
                    {st.missingEnv.length > 0 ? (
                      <div className="text-xs leading-relaxed" style={{ color: COLORS.muted }}>
                        {isAr ? 'متغيرات ناقصة:' : 'Missing env:'}{' '}
                        <span className="font-mono" dir="ltr">
                          {st.missingEnv.join('، ')}
                        </span>
                      </div>
                    ) : (
                      <div className="text-xs" style={{ color: st.configured ? COLORS.success : COLORS.muted }}>
                        {st.configured
                          ? (isAr ? 'مهيأ وجاهز' : 'Configured and ready')
                          : (isAr ? 'معطّل (إغلاق آمن)' : 'Disabled (fail-closed)')}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            <div className="flex items-center justify-between text-xs pt-1" style={{ color: COLORS.muted }}>
              <span>
                {isAr
                  ? `رسائل آخر 24 ساعة: ${data.smsStats.sent24h} ناجحة / ${data.smsStats.failed24h} فاشلة`
                  : `SMS last 24h: ${data.smsStats.sent24h} sent / ${data.smsStats.failed24h} failed`}
              </span>
              <span className="font-mono" dir="ltr">
                {new Date(data.checkedAt).toLocaleTimeString(isAr ? 'ar-LY' : 'en-US')}
              </span>
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
