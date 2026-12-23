'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { TrendingUp, TrendingDown, DollarSign, BarChart3, SearchCheck, RefreshCw, ShieldCheck, AlertTriangle, Info } from 'lucide-react';
import { useLanguageStore } from '@/stores/language-store';
import { useAdminAuthStore } from '@/stores/admin-auth-store';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { COLORS, LoadingSkeleton, ErrorDisplay } from '@/components/admin/shared';

// ─── Financial View ─────────────────────────────────────────
interface ReconFinding {
  severity: 'error' | 'warning' | 'info';
  code: string;
  orderId?: string;
  detail: string;
}
interface ReconReport {
  checkedAt: string;
  checkedOrders: number;
  findings: ReconFinding[];
  totals: {
    ordersWithPaidPayments: number;
    refundsLedgerTotal: number;
    walletLedgerRefundsTotal: number;
    codCollectedShipments: number;
    codCollectedAmount: number;
    /** R-17: العدد الكلي للمدفوعات المعلقة المتجاوزة المهلة (القائمة المعروضة مقتطعة عند >20) */
    stalePendingPayments?: number;
  };
}

const RECON_SEVERITY: Record<string, { ar: string; en: string; color: string; icon: React.ReactNode }> = {
  error: { ar: 'خطأ مالي', en: 'Financial error', color: COLORS.danger, icon: <AlertTriangle className="h-4 w-4" /> },
  warning: { ar: 'انحراف سجلي', en: 'Ledger drift', color: COLORS.warning, icon: <Info className="h-4 w-4" /> },
  info: { ar: 'معلوماتي', en: 'Info', color: COLORS.active, icon: <Info className="h-4 w-4" /> },
};

export function FinancialView() {
  const { t, language } = useLanguageStore();
  const { authFetch } = useAdminAuthStore();
  const [reconReport, setReconReport] = useState<ReconReport | null>(null);
  const [reconLoading, setReconLoading] = useState(false);
  const [reconError, setReconError] = useState<string | null>(null);

  // كشف لا إصلاح: اللوحة تستدعي مسار المطابقة المحمي وتعرض التقرير فقط
  const runRecon = async () => {
    setReconLoading(true);
    setReconError(null);
    try {
      const res = await authFetch('/api/admin/payments/reconcile', { method: 'POST' });
      if (!res.ok) {
        setReconError(language === 'ar' ? 'تعذر تنفيذ المطابقة' : 'Reconciliation failed');
        return;
      }
      setReconReport((await res.json()) as ReconReport);
    } catch {
      setReconError(language === 'ar' ? 'تعذر الوصول لخدمة المطابقة' : 'Reconciliation service unreachable');
    } finally {
      setReconLoading(false);
    }
  };

  const { data, isLoading, error } = useQuery({
    queryKey: ['financial'],
    queryFn: () => authFetch('/api/admin/financial').then((r) => r.json()),
    refetchInterval: 30000,
  });

  if (isLoading) return <LoadingSkeleton />;
  if (error) return <ErrorDisplay message={String(error)} />;
  if (!data) return null;

  const accountTypeLabels: Record<string, { ar: string; en: string; color: string }> = {
    asset: { ar: 'أصول', en: 'Assets', color: COLORS.active },
    liability: { ar: 'التزامات', en: 'Liabilities', color: COLORS.warning },
    equity: { ar: 'حقوق الملكية', en: 'Equity', color: COLORS.purple },
    revenue: { ar: 'إيرادات', en: 'Revenue', color: COLORS.success },
    expense: { ar: 'مصروفات', en: 'Expenses', color: COLORS.danger },
  };

  const statCards = [
    {
      label: t('admin.totalRevenue'),
      value: `${data.totalRevenue.toFixed(2)} ${t('product.currency')}`,
      icon: <TrendingUp className="h-5 w-5" />,
      color: COLORS.success,
    },
    {
      label: t('admin.totalExpenses'),
      value: `${data.totalExpenses.toFixed(2)} ${t('product.currency')}`,
      icon: <TrendingDown className="h-5 w-5" />,
      color: COLORS.danger,
    },
    {
      label: t('admin.netIncome'),
      value: `${data.netIncome.toFixed(2)} ${t('product.currency')}`,
      icon: <DollarSign className="h-5 w-5" />,
      color: data.netIncome >= 0 ? COLORS.success : COLORS.danger,
    },
    {
      label: t('admin.ledgerAccounts'),
      value: data.accounts?.length?.toString() || '0',
      icon: <BarChart3 className="h-5 w-5" />,
      color: COLORS.active,
    },
  ];

  return (
    <div className="space-y-6">
      {/* Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {statCards.map((card, i) => (
          <div
            key={i}
            className="group relative rounded-xl p-5 border transition-all duration-300 hover:scale-[1.02] cc-stat-card"
            style={{ backgroundColor: COLORS.surface, borderColor: COLORS.border }}
          >
            <div
              className="absolute inset-0 rounded-xl opacity-0 group-hover:opacity-100 transition-opacity duration-300 pointer-events-none"
              style={{ boxShadow: `0 0 20px ${card.color}20, 0 0 40px ${card.color}10` }}
            />
            <div className="relative z-10">
              <div className="flex items-center justify-between mb-3">
                <div
                  className="w-10 h-10 rounded-lg flex items-center justify-center"
                  style={{ backgroundColor: `${card.color}20`, color: card.color }}
                >
                  {card.icon}
                </div>
              </div>
              <div className="text-2xl font-bold mb-1" style={{ color: COLORS.text }}>
                {card.value}
              </div>
              <div className="text-sm" style={{ color: COLORS.muted }}>{card.label}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Payment Reconciliation — كشف لا إصلاح (الفلسفة ذاتها) */}
      <Card className="border" style={{ backgroundColor: COLORS.surface, borderColor: COLORS.border }}>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2">
            <SearchCheck className="h-5 w-5" style={{ color: COLORS.success }} />
            <div>
              <CardTitle className="text-base" style={{ color: COLORS.text }}>
                {language === 'ar' ? 'المطابقة الدورية للدفعات' : 'Payment Reconciliation'}
              </CardTitle>
              <p className="text-xs mt-0.5" style={{ color: COLORS.muted }}>
                {language === 'ar'
                  ? 'مقارنة الدفعات بسجل الاستردادات ودفتر المحفظة — كشف لا إصلاح'
                  : 'Payments vs refunds vs wallet ledger — detect, never auto-fix'}
              </p>
            </div>
          </div>
          <button
            onClick={runRecon}
            disabled={reconLoading}
            className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 min-h-[44px]"
            style={{ backgroundColor: COLORS.success + '20', color: COLORS.success }}
          >
            <RefreshCw className={`h-4 w-4 ${reconLoading ? 'animate-spin' : ''}`} />
            {reconLoading
              ? (language === 'ar' ? 'جارٍ الفحص…' : 'Running…')
              : (language === 'ar' ? 'تشغيل المطابقة الآن' : 'Run now')}
          </button>
        </CardHeader>
        <CardContent>
          {reconError && (
            <p className="text-sm mb-3" style={{ color: COLORS.danger }}>{reconError}</p>
          )}
          {!reconReport && !reconError && (
            <p className="text-sm text-center py-6" style={{ color: COLORS.muted }}>
              {language === 'ar'
                ? 'المطابقة الدورية تعمل آلياً كل ١٥ دقيقة (recon-scheduler) — أو شغّلها الآن لعرض آخر تقرير'
                : 'Scheduled reconciliation runs every 15 minutes (recon-scheduler) — or run it now for a fresh report'}
            </p>
          )}
          {reconReport && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-center">
                {[
                  { label: language === 'ar' ? 'الطلبات المفحوصة' : 'Orders', value: String(reconReport.checkedOrders) },
                  { label: language === 'ar' ? 'طلبات مدفوعة' : 'Paid orders', value: String(reconReport.totals.ordersWithPaidPayments) },
                  { label: language === 'ar' ? 'استردادات (السجل)' : 'Refunds (ledger)', value: reconReport.totals.refundsLedgerTotal.toFixed(2) },
                  { label: language === 'ar' ? 'استردادات المحفظة' : 'Wallet refunds', value: reconReport.totals.walletLedgerRefundsTotal.toFixed(2) },
                  { label: language === 'ar' ? 'شحنات COD محصّلة' : 'COD collected', value: String(reconReport.totals.codCollectedShipments) },
                  { label: language === 'ar' ? 'مبالغ COD' : 'COD amount', value: reconReport.totals.codCollectedAmount.toFixed(2) },
                ].map((s, i) => (
                  <div key={i} className="rounded-lg p-2.5" style={{ backgroundColor: COLORS.bg + '80' }}>
                    <div className="text-base font-bold" style={{ color: COLORS.text }}>{s.value}</div>
                    <div className="text-[11px]" style={{ color: COLORS.muted }}>{s.label}</div>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs" style={{ color: COLORS.muted }}>
                <ShieldCheck className="h-3.5 w-3.5" style={{ color: reconReport.findings.length === 0 ? COLORS.success : COLORS.warning }} />
                <span>{language === 'ar' ? `آخر فحص: ${new Date(reconReport.checkedAt).toLocaleString('ar-LY')}` : `Last run: ${new Date(reconReport.checkedAt).toLocaleString()}`}</span>
                <span>
                  {reconReport.findings.filter((f) => f.severity === 'error').length} {language === 'ar' ? 'خطأ' : 'errors'} /
                  {' '}{reconReport.findings.filter((f) => f.severity === 'warning').length} {language === 'ar' ? 'انحراف' : 'warnings'} /
                  {' '}{reconReport.findings.filter((f) => f.severity === 'info').length} {language === 'ar' ? 'معلوماتي' : 'info'}
                </span>
              </div>
              {reconReport.findings.length === 0 ? (
                <p className="text-sm text-center py-4" style={{ color: COLORS.success }}>
                  {language === 'ar' ? 'لا فروقات — الأستاذة متطابقة' : 'No discrepancies — ledgers are consistent'}
                </p>
              ) : (
                <div className="max-h-96 overflow-y-auto rounded-lg border" style={{ borderColor: COLORS.border }}>
                  {reconReport.findings.map((f, i) => {
                    const sev = RECON_SEVERITY[f.severity] ?? RECON_SEVERITY.info;
                    return (
                      <div key={i} className="flex items-start gap-3 px-4 py-3 border-b last:border-b-0" style={{ borderColor: COLORS.border }}>
                        <span className="mt-0.5 shrink-0" style={{ color: sev.color }}>{sev.icon}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-bold" style={{ color: sev.color }}>{f.code}</span>
                            <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ backgroundColor: sev.color + '20', color: sev.color }}>
                              {language === 'ar' ? sev.ar : sev.en}
                            </span>
                            {f.orderId && (
                              <span className="font-mono text-[11px]" style={{ color: COLORS.muted }}>{f.orderId}</span>
                            )}
                          </div>
                          <p className="text-xs mt-1 break-words" style={{ color: COLORS.text }}>{f.detail}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Chart of Accounts */}
      <Card className="border" style={{ backgroundColor: COLORS.surface, borderColor: COLORS.border }}>
        <CardHeader>
          <CardTitle className="text-base" style={{ color: COLORS.text }}>
            {t('admin.ledgerAccounts')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow style={{ borderColor: COLORS.border }}>
                <TableHead style={{ color: COLORS.muted }}>Code</TableHead>
                <TableHead style={{ color: COLORS.muted }}>{language === 'ar' ? 'الاسم' : 'Name'}</TableHead>
                <TableHead style={{ color: COLORS.muted }}>{language === 'ar' ? 'النوع' : 'Type'}</TableHead>
                <TableHead style={{ color: COLORS.muted }}>{language === 'ar' ? 'الرصيد' : 'Balance'}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.accounts?.map((account: { id: string; code: string; nameAr: string; nameEn: string; type: string; balance: number }) => {
                const typeInfo = accountTypeLabels[account.type] || { ar: account.type, en: account.type, color: COLORS.muted };
                return (
                  <TableRow key={account.id} style={{ borderColor: COLORS.border }}>
                    <TableCell>
                      <span className="font-mono text-sm" style={{ color: COLORS.active }}>{account.code}</span>
                    </TableCell>
                    <TableCell style={{ color: COLORS.text }}>
                      {language === 'ar' ? account.nameAr : account.nameEn}
                    </TableCell>
                    <TableCell>
                      <span className="text-xs px-2 py-1 rounded-full" style={{ backgroundColor: `${typeInfo.color}20`, color: typeInfo.color }}>
                        {language === 'ar' ? typeInfo.ar : typeInfo.en}
                      </span>
                    </TableCell>
                    <TableCell style={{ color: COLORS.text }}>
                      {account.balance.toFixed(2)} {t('product.currency')}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Recent Journal Entries */}
      <Card className="border" style={{ backgroundColor: COLORS.surface, borderColor: COLORS.border }}>
        <CardHeader>
          <CardTitle className="text-base" style={{ color: COLORS.text }}>
            {t('admin.journalEntries')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {!data.recentEntries || data.recentEntries.length === 0 ? (
            <p className="text-sm text-center py-8" style={{ color: COLORS.muted }}>
              {t('common.noData')}
            </p>
          ) : (
            <div className="space-y-3">
              {data.recentEntries.map((entry: { id: string; entryNumber: string; descriptionAr: string; descriptionEn: string; reference: string | null; entryDate: string; lines: { id: string; accountCode: string; accountNameAr: string; accountNameEn: string; debit: number; credit: number }[] }) => (
                <div key={entry.id} className="rounded-lg p-4" style={{ backgroundColor: `${COLORS.bg}80` }}>
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-sm" style={{ color: COLORS.active }}>{entry.entryNumber}</span>
                      <span className="text-sm" style={{ color: COLORS.text }}>
                        {language === 'ar' ? entry.descriptionAr : entry.descriptionEn}
                      </span>
                    </div>
                    <span className="text-xs" style={{ color: COLORS.muted }}>
                      {new Date(entry.entryDate).toLocaleDateString(language === 'ar' ? 'ar-LY' : 'en-US')}
                    </span>
                  </div>
                  {entry.reference && (
                    <p className="text-xs mb-2" style={{ color: COLORS.muted }}>
                      Ref: {entry.reference}
                    </p>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    {entry.lines?.map((line) => (
                      <div key={line.id} className="flex items-center justify-between text-xs rounded p-1.5" style={{ backgroundColor: COLORS.surface }}>
                        <span style={{ color: COLORS.text }}>
                          {line.accountCode} - {language === 'ar' ? line.accountNameAr : line.accountNameEn}
                        </span>
                        <span style={{ color: line.debit > 0 ? COLORS.success : COLORS.danger }}>
                          {line.debit > 0 ? `Dr ${line.debit}` : `Cr ${line.credit}`} {t('product.currency')}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
