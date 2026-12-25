'use client';

import React, { useState, useCallback } from 'react';
import { useLanguageStore } from '@/stores/language-store';
import {
  Download, FileArchive, Code2, Database, Smartphone, Monitor,
  Server, Shield, CheckCircle2, Copy, Check, ChevronDown, ChevronUp,
  Clock, HardDrive, Cpu, Globe, GitBranch, Package, Layers,
  ArrowDownToLine, ExternalLink, Terminal, Zap, KeyRound
} from 'lucide-react';

type DownloadType = 'full' | 'source';

interface FileInfo {
  fileName: string;
  size: number;
  sizeFormatted: string;
  lastModified: string;
  supportsResume: boolean;
  descAr: string;
  descEn: string;
}

const TYPE_CONFIG: Record<DownloadType, {
  icon: typeof Code2;
  titleAr: string; titleEn: string;
  subtitleAr: string; subtitleEn: string;
  badgeAr: string; badgeEn: string;
  badgeColor: string;
  gradient: string;
  contentsAr: string[]; contentsEn: string[];
  installSteps: { code: string; descAr: string; descEn: string }[];
}> = {
  full: {
    icon: HardDrive,
    titleAr: 'المشروع الكامل',
    titleEn: 'Complete Project',
    subtitleAr: 'الكود المصدري + node_modules + ملفات البناء',
    subtitleEn: 'Source code + node_modules + build files',
    badgeAr: 'كامل',
    badgeEn: 'Full',
    badgeColor: '#F59E0B',
    gradient: 'linear-gradient(135deg, #D97706, #F59E0B)',
    contentsAr: [
      'الكود المصدري الكامل (src/)',
      'حزم Node.js الكاملة (node_modules/)',
      'ملفات البناء المحسّنة (.next/)',
      'قاعدة البيانات (prisma/ + db/)',
      'الأصول الثابتة والمنتجات (public/)',
      'الخدمات المصغرة (mini-services/)',
      'سكريبتات الأدوات (scripts/)',
      'ملفات الإعدادات والتكوين',
      'ملف .env.example (بدون بيانات سرية)',
    ],
    contentsEn: [
      'Complete source code (src/)',
      'Full Node.js packages (node_modules/)',
      'Optimized build files (.next/)',
      'Database schema & data (prisma/ + db/)',
      'Static assets & products (public/)',
      'Mini services (mini-services/)',
      'Utility scripts (scripts/)',
      'Configuration files',
      '.env.example (no secrets included)',
    ],
    installSteps: [
      { code: 'tar -xzf nabdh-almadina-full.tar.gz', descAr: 'فك ضغط الملف المحمّل', descEn: 'Extract the downloaded archive' },
      { code: 'cd nabdh-almadina', descAr: 'الدخول لمجلد المشروع', descEn: 'Enter the project directory' },
      { code: 'cp .env.example .env', descAr: 'نسخ ملف البيئة وتعديله', descEn: 'Copy and edit the environment file' },
      { code: 'bun run db:push', descAr: 'تهيئة قاعدة البيانات', descEn: 'Initialize the database' },
      { code: 'bun run dev', descAr: 'تشغيل الخادم المحلي', descEn: 'Start the development server' },
    ],
  },
  source: {
    icon: Code2,
    titleAr: 'الكود المصدري فقط',
    titleEn: 'Source Code Only',
    subtitleAr: 'بدون node_modules — يتطلب bun install',
    subtitleEn: 'Without node_modules — requires bun install',
    badgeAr: 'مصدري',
    badgeEn: 'Source',
    badgeColor: '#00897B',
    gradient: 'linear-gradient(135deg, #004B63, #00897B)',
    contentsAr: [
      'الكود المصدري الكامل (src/)',
      'قاعدة البيانات (prisma/)',
      'الأصول الثابتة (public/)',
      'الخدمات المصغرة (mini-services/)',
      'سكريبتات الأدوات (scripts/)',
      'ملفات الإعدادات والتكوين',
      'ملف .env.example',
    ],
    contentsEn: [
      'Complete source code (src/)',
      'Database schema (prisma/)',
      'Static assets (public/)',
      'Mini services (mini-services/)',
      'Utility scripts (scripts/)',
      'Configuration files',
      '.env.example',
    ],
    installSteps: [
      { code: 'tar -xzf nabdh-almadina-source.tar.gz', descAr: 'فك ضغط الملف المحمّل', descEn: 'Extract the downloaded archive' },
      { code: 'cd nabdh-almadina && bun install', descAr: 'تثبيت الحزم المطلوبة', descEn: 'Install required dependencies' },
      { code: 'cp .env.example .env', descAr: 'نسخ ملف البيئة وتعديله', descEn: 'Copy and edit the environment file' },
      { code: 'bun run db:push', descAr: 'تهيئة قاعدة البيانات', descEn: 'Initialize the database' },
      { code: 'bun run dev', descAr: 'تشغيل الخادم المحلي', descEn: 'Start the development server' },
    ],
  },
};

// ─── Prisma 7 Push Kit (owner/maintenance channel — not for store customers) ───
// Verified 2026-12-22: sha256 matches public/downloads/SHA256SUMS,
// `git bundle verify` OK against base 4d0536a, pure fast-forward 0 behind / 7 ahead.
const PUSH_KIT = {
  bundlePath: '/downloads/fix-p0-prisma7-7commits-2026-12-22.bundle',
  bundleName: 'fix-p0-prisma7-7commits-2026-12-22.bundle',
  sha256: '7871bdea584117c738846e73ea053473b54285558b9b09d8aae82e1783906f2e',
  sizeBytes: 91973,
  base: '4d0536a477ac197c70350e7260443f0840763ad5',
  head: '22417e5a0b7e23eb66d49c0ad51ab88157430b18',
  commits: [
    { sha: '7e99f8b2613a1197fa491a2c7b4dcfc4475a2dcc', subject: 'docs: record phase-1 baseline verification report (2026-12-22)' },
    { sha: '5e15b854d8f8d3752fe79c5ecb0c43e91217e90b', subject: 'fix(deps): upgrade Prisma family to 7.10.1 with runtime driver adapters' },
    { sha: '8b31baee9a207813e8b04f6edfabe62e75db9b3d', subject: 'feat(prisma): add Prisma 7 config files; move URLs out of schemas' },
    { sha: '723e6504cc7db710b675958e5a3e2afd6d0d07b3', subject: 'feat(db): rebuild client construction on Prisma 7 driver adapters' },
    { sha: 'e31be29b4530b1f23d0f7e95854b0870de369435', subject: 'test: adapt integration test to Prisma 7 CLI; recover the PG-isolated suite' },
    { sha: '7f61cec48ba94923eebdf19e26fa7e89bc82542d', subject: 'ci: drop removed --skip-generate flag from the isolated-db push step' },
    { sha: '22417e5a0b7e23eb66d49c0ad51ab88157430b18', subject: 'docs: record phase-3 Prisma 7 migration execution report and readiness addendum' },
  ],
};

export function ProjectDownloadPage({ onBack }: { onBack?: () => void }) {
  const { language } = useLanguageStore();
  const isAr = language === 'ar';
  const direction = isAr ? 'rtl' : 'ltr';

  const [selectedType, setSelectedType] = useState<DownloadType>('full');
  // Static metadata — /api/download-project is intentionally NOT called on mount:
  // compiling that route (auth-utils → db → the generated Prisma client) stacks on
  // top of the heavy store-page compile and can OOM this memory-constrained
  // workbench's dev server. The push kit below uses static /downloads files anyway.
  const [fileInfos] = useState<Record<DownloadType, FileInfo | null>>({
    full: {
      fileName: 'nabdh-almadina-full.tar.gz',
      size: 650000000,
      sizeFormatted: '~620 MB',
      lastModified: '2026-12-22T00:00:00.000Z',
      supportsResume: true,
      descAr: TYPE_CONFIG.full.titleAr,
      descEn: TYPE_CONFIG.full.titleEn,
    },
    source: {
      fileName: 'nabdh-almadina-source.tar.gz',
      size: 25000000,
      sizeFormatted: '~24 MB',
      lastModified: '2026-12-22T00:00:00.000Z',
      supportsResume: true,
      descAr: TYPE_CONFIG.source.titleAr,
      descEn: TYPE_CONFIG.source.titleEn,
    },
  });
  const [downloadComplete, setDownloadComplete] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [showKit, setShowKit] = useState(false);
  const [kitCopied, setKitCopied] = useState(false);

  // ── Owner push-token form state (agent-push alternative channel) ──
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [tokenValue, setTokenValue] = useState('');
  const [tokenStatus, setTokenStatus] = useState<'idle' | 'checking' | 'saving' | 'saved' | 'error'>('idle');
  const [tokenPrefix, setTokenPrefix] = useState('');
  const [tokenStored, setTokenStored] = useState<boolean | null>(null);
  const [tokenError, setTokenError] = useState('');
  const loadingInfo = false;

  const config = TYPE_CONFIG[selectedType];
  const fileInfo = fileInfos[selectedType];

  const downloadUrl = `/api/download-project?type=${selectedType}`;

  // ── Owner push-token handlers (token never enters the chat) ──
  const checkTokenStored = useCallback(async () => {
    setTokenStatus('checking');
    try {
      const res = await fetch('/api/owner-push-token');
      const data = (await res.json()) as { present?: boolean };
      setTokenStored(!!data.present);
    } catch {
      setTokenStored(false);
    }
    setTokenStatus('idle');
  }, []);

  const handleTokenSubmit = useCallback(async () => {
    setTokenError('');
    setTokenStatus('saving');
    try {
      const res = await fetch('/api/owner-push-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tokenValue }),
      });
      const data = (await res.json()) as { ok?: boolean; prefix?: string; error?: string };
      if (res.ok && data.ok) {
        setTokenPrefix(data.prefix || '');
        setTokenStatus('saved');
        setTokenValue('');
        setTokenStored(true);
      } else {
        setTokenError(data.error || 'request-failed');
        setTokenStatus('error');
      }
    } catch {
      setTokenError('network-error');
      setTokenStatus('error');
    }
  }, [tokenValue]);



  // Download: use browser's native download manager (fast, memory-efficient, supports resume)
  const handleDownload = useCallback(() => {
    setDownloadComplete(false);

    // Use a hidden anchor to trigger the browser's built-in download
    // This streams directly to disk (no RAM spike), shows progress in browser download bar,
    // and natively supports resume via HTTP Range Requests
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = fileInfo?.fileName || `nabdh-almadina-${selectedType}.tar.gz`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    // Show confirmation after a short delay (gives browser time to start the download)
    setTimeout(() => {
      setDownloadComplete(true);
    }, 1500);
  }, [downloadUrl, fileInfo, selectedType]);

  const handleCopyLink = async () => {
    const absoluteUrl = `${window.location.origin}${downloadUrl}`;
    try {
      await navigator.clipboard.writeText(absoluteUrl);
    } catch {
      const textArea = document.createElement('textarea');
      textArea.value = absoluteUrl;
      textArea.style.position = 'fixed';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleWgetCopy = async () => {
    const cmd = `wget -c "${window.location.origin}${downloadUrl}"`;
    try {
      await navigator.clipboard.writeText(cmd);
    } catch {
      // silent
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleKitShaCopy = async () => {
    try {
      await navigator.clipboard.writeText(PUSH_KIT.sha256);
    } catch {
      const textArea = document.createElement('textarea');
      textArea.value = PUSH_KIT.sha256;
      textArea.style.position = 'fixed';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
    }
    setKitCopied(true);
    setTimeout(() => setKitCopied(false), 2500);
  };

  // Tech stack items
  const techStack = [
    { icon: Globe, nameAr: 'Next.js 16', nameEn: 'Next.js 16', color: '#00897B' },
    { icon: Code2, nameAr: 'TypeScript 5', nameEn: 'TypeScript 5', color: '#3178C6' },
    { icon: Database, nameAr: 'Prisma + SQLite', nameEn: 'Prisma + SQLite', color: '#2D3748' },
    { icon: Smartphone, nameAr: 'Capacitor', nameEn: 'Capacitor', color: '#119EFF' },
    { icon: Monitor, nameAr: 'shadcn/ui', nameEn: 'shadcn/ui', color: '#A78BFA' },
    { icon: Server, nameAr: 'Zustand v5', nameEn: 'Zustand v5', color: '#F59E0B' },
    { icon: Layers, nameAr: 'Tailwind CSS 4', nameEn: 'Tailwind CSS 4', color: '#06B6D4' },
    { icon: GitBranch, nameAr: 'Framer Motion', nameEn: 'Framer Motion', color: '#FF6F61' },
  ];

  // Project features
  const features = [
    { icon: Monitor, titleAr: 'واجهة المتجر', titleEn: 'Store Interface', descAr: 'متجر إلكتروني كامل بتصميم احترافي', descEn: 'Full e-commerce store with professional design' },
    { icon: Smartphone, titleAr: 'تطبيق الموبايل', titleEn: 'Mobile App', descAr: 'تطبيق أندرويد محاكى داخل المتصفح', descEn: 'Simulated Android app in browser' },
    { icon: Shield, titleAr: 'لوحة التحكم', titleEn: 'Admin Panel', descAr: 'إدارة كاملة للمنتجات والطلبات والشحن', descEn: 'Full management for products, orders & shipping' },
    { icon: Cpu, titleAr: 'ذكاء اصطناعي', titleEn: 'AI Integration', descAr: 'محادثة ذكية وبحث صوتي وتحليل صور', descEn: 'Smart chat, voice search & image analysis' },
  ];

  return (
    <div dir={direction} className="min-h-screen flex flex-col" style={{ background: '#0A1628' }}>
      {/* Animated background */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden">
        <div className="absolute inset-0 opacity-30" style={{
          background: 'radial-gradient(ellipse at 30% 20%, rgba(0,137,123,0.15) 0%, transparent 50%), radial-gradient(ellipse at 70% 80%, rgba(0,75,99,0.15) 0%, transparent 50%)',
        }} />
        <div className="absolute inset-0 opacity-[0.03]" style={{
          backgroundImage: 'linear-gradient(rgba(255,255,255,0.1) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.1) 1px, transparent 1px)',
          backgroundSize: '60px 60px',
        }} />
      </div>

      {/* Content */}
      <div className="relative z-10 flex-1 flex flex-col">
        {/* Header */}
        <header className="max-w-2xl mx-auto w-full px-6 pt-8 pb-4">
          {onBack && (
            <button
              onClick={onBack}
              className="flex items-center gap-2 px-4 py-2 rounded-xl text-gray-400 hover:text-white transition-all hover:bg-white/10 mb-6"
            >
              <ChevronDown className="w-4 h-4 rotate-90" />
              <span className="text-sm">{isAr ? 'العودة' : 'Back'}</span>
            </button>
          )}

          {/* Logo & Title */}
          <div className="text-center mb-8">
            <div className="relative mx-auto mb-6" style={{ width: '110px', height: '110px' }}>
              <div
                className="absolute rounded-full animate-spin"
                style={{
                  inset: '-4px',
                  background: 'conic-gradient(from 0deg, #004B63, #00897B, #26A69A, #00897B, #004B63)',
                  boxShadow: '0 12px 40px rgba(0,137,123,0.4)',
                  animationDuration: '8s',
                }}
              />
              <div className="absolute inset-0 rounded-full overflow-hidden" style={{ background: '#FFFFFF' }}>
                <img
                  src="/logo-circle.png?v=2"
                  alt={isAr ? 'شعار نبض المدينة' : 'City Pulse Logo'}
                  style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                />
              </div>
            </div>

            <h1 className="text-4xl font-bold text-white mb-2">
              {isAr ? 'نبض المدينة' : 'City Pulse'}
            </h1>
            <p className="text-lg text-gray-400 mb-4">
              {isAr ? 'تحميل المشروع الكامل' : 'Download Complete Project'}
            </p>

            {/* Badges */}
            <div className="flex items-center justify-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold" style={{
                background: 'rgba(0,137,123,0.15)', color: '#00897B', border: '1px solid rgba(0,137,123,0.3)',
              }}>
                <Zap className="w-3 h-3" />
                {isAr ? 'استئناف مدعوم' : 'Resume OK'}
              </span>
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold" style={{
                background: 'rgba(59,130,246,0.15)', color: '#60A5FA', border: '1px solid rgba(59,130,246,0.3)',
              }}>
                <Package className="w-3 h-3" />
                {fileInfo?.sizeFormatted || '...'}
              </span>
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold" style={{
                background: 'rgba(167,139,250,0.15)', color: '#A78BFA', border: '1px solid rgba(167,139,250,0.3)',
              }}>
                <FileArchive className="w-3 h-3" />
                tar.gz
              </span>
            </div>
          </div>
        </header>

        {/* Main Content */}
        <main className="flex-1 max-w-2xl mx-auto w-full px-6 pb-8">
          {/* ── Type Selection Cards ── */}
          <div className="grid grid-cols-2 gap-4 mb-6">
            {(['full', 'source'] as DownloadType[]).map((type) => {
              const cfg = TYPE_CONFIG[type];
              const info = fileInfos[type];
              const isSelected = selectedType === type;
              return (
                <button
                  key={type}
                  onClick={() => { setSelectedType(type); setDownloadComplete(false); }}
                  className="relative rounded-2xl p-4 border-2 transition-all duration-300 text-right"
                  style={{
                    background: isSelected
                      ? 'linear-gradient(180deg, rgba(0,137,123,0.15) 0%, rgba(0,75,99,0.08) 100%)'
                      : 'rgba(255,255,255,0.03)',
                    borderColor: isSelected ? 'rgba(0,137,123,0.5)' : 'rgba(255,255,255,0.08)',
                    boxShadow: isSelected ? '0 0 24px rgba(0,137,123,0.15)' : 'none',
                  }}
                >
                  {isSelected && (
                    <div className="absolute top-0 left-1/2 -translate-x-1/2 w-2/3 h-0.5 rounded-full" style={{
                      background: 'linear-gradient(90deg, transparent, #00897B, transparent)',
                      boxShadow: '0 0 12px rgba(0,137,123,0.5)',
                    }} />
                  )}
                  <div className="flex items-center gap-3 mb-3">
                    <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{
                      background: isSelected ? 'rgba(0,137,123,0.2)' : 'rgba(255,255,255,0.05)',
                      border: `1px solid ${isSelected ? 'rgba(0,137,123,0.3)' : 'rgba(255,255,255,0.1)'}`,
                    }}>
                      <cfg.icon className="w-5 h-5" style={{ color: isSelected ? '#00897B' : '#94A3B8' }} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-white font-bold text-sm">
                        {isAr ? cfg.titleAr : cfg.titleEn}
                      </div>
                      <span className="inline-block px-2 py-0.5 rounded text-[10px] font-semibold mt-0.5" style={{
                        background: `${cfg.badgeColor}20`, color: cfg.badgeColor,
                      }}>
                        {isAr ? cfg.badgeAr : cfg.badgeEn}
                      </span>
                    </div>
                    {isSelected && (
                      <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                    )}
                  </div>
                  <p className="text-gray-500 text-[11px] leading-relaxed">
                    {isAr ? cfg.subtitleAr : cfg.subtitleEn}
                  </p>
                  <div className="mt-2 pt-2 border-t border-white/5">
                    <span className="text-gray-400 text-[10px]">
                      {loadingInfo ? '...' : (info?.sizeFormatted || (isAr ? 'غير متوفر' : 'N/A'))}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* ── Download Card ── */}
          <div className="rounded-3xl p-6 border border-white/10 mb-6 relative overflow-hidden" style={{
            background: 'linear-gradient(180deg, rgba(0,137,123,0.1) 0%, rgba(0,75,99,0.05) 100%)',
            borderColor: 'rgba(0,137,123,0.25)',
          }}>
            {/* Glow effect */}
            <div className="absolute top-0 left-1/2 -translate-x-1/2 w-3/4 h-1 rounded-full" style={{
              background: 'linear-gradient(90deg, transparent, #00897B, transparent)',
              boxShadow: '0 0 20px rgba(0,137,123,0.5)',
            }} />

            <div className="flex items-center gap-4 mb-5 mt-1">
              <div className="w-16 h-16 rounded-2xl flex items-center justify-center" style={{
                background: 'linear-gradient(135deg, rgba(0,137,123,0.3), rgba(0,75,99,0.3))',
                border: '1px solid rgba(0,137,123,0.3)',
              }}>
                <config.icon className="w-8 h-8 text-emerald-400" />
              </div>
              <div className="flex-1">
                <h3 className="text-white font-bold text-xl">
                  {isAr ? config.titleAr : config.titleEn}
                </h3>
                <p className="text-gray-400 text-sm">
                  {isAr ? config.subtitleAr : config.subtitleEn}
                </p>
              </div>
            </div>

            {/* Info Grid */}
            <div className="grid grid-cols-4 gap-3 mb-5">
              {[
                { label: isAr ? 'الإصدار' : 'Version', value: '1.0.0' },
                { label: isAr ? 'الحجم' : 'Size', value: fileInfo?.sizeFormatted || '...' },
                { label: isAr ? 'الصيغة' : 'Format', value: 'tar.gz' },
                { label: isAr ? 'الاستئناف' : 'Resume', value: isAr ? 'نعم' : 'Yes' },
              ].map((item) => (
                <div key={item.label} className="text-center p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.05)' }}>
                  <div className="text-gray-500 text-[10px] mb-1">{item.label}</div>
                  <div className="text-white font-semibold text-sm">{item.value}</div>
                </div>
              ))}
            </div>

            {/* Download Complete */}
            {downloadComplete && (
              <div className="mb-5 p-4 rounded-xl text-center" style={{
                background: 'rgba(0,137,123,0.1)',
                border: '1px solid rgba(0,137,123,0.3)',
              }}>
                <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto mb-2" />
                <p className="text-emerald-400 font-semibold">
                  {isAr ? 'جاري التحميل — تابع التقدم من شريط تحميل المتصفح' : 'Download started — check your browser download bar'}
                </p>
                <p className="text-gray-400 text-xs mt-1">
                  {isAr ? 'يمكنك إعادة التحميل إذا لزم الأمر' : 'You can download again if needed'}
                </p>
              </div>
            )}

            {/* Download Button */}
            <button
              onClick={handleDownload}
              disabled={!fileInfo}
              className="w-full py-4 rounded-2xl text-white font-bold text-base transition-all duration-300 flex items-center justify-center gap-3 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
              style={{
                background: downloadComplete
                  ? 'linear-gradient(135deg, #059669, #00897B)'
                  : 'linear-gradient(135deg, #004B63, #00897B)',
                boxShadow: '0 8px 32px rgba(0,137,123,0.3)',
              }}
            >
              {downloadComplete ? (
                <>
                  <ArrowDownToLine className="w-5 h-5" />
                  <span>{isAr ? 'تحميل مرة أخرى' : 'Download Again'}</span>
                </>
              ) : (
                <>
                  <Download className="w-5 h-5" />
                  <span>{isAr ? `تحميل ${config.titleAr}` : `Download ${config.titleEn}`}</span>
                </>
              )}
            </button>

            {/* Links row */}
            <div className="mt-4 flex items-center justify-center gap-4 text-xs">
              <a
                href={downloadUrl}
                className="text-gray-400 hover:text-white transition-colors no-underline flex items-center gap-1"
              >
                <ExternalLink className="w-3 h-3" />
                {isAr ? 'رابط مباشر' : 'Direct link'}
              </a>
              <span className="text-gray-700">|</span>
              <button
                onClick={handleCopyLink}
                className="text-gray-400 hover:text-white transition-colors flex items-center gap-1"
              >
                {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {copied ? (isAr ? 'تم النسخ!' : 'Copied!') : (isAr ? 'نسخ الرابط' : 'Copy link')}
              </button>
              <span className="text-gray-700">|</span>
              <button
                onClick={handleWgetCopy}
                className="text-gray-400 hover:text-white transition-colors flex items-center gap-1"
              >
                <Terminal className="w-3 h-3" />
                wget
              </button>
            </div>
          </div>

          {/* What's included comparison */}
          <div className="rounded-2xl p-5 border border-white/10 mb-6" style={{
            background: 'linear-gradient(180deg, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0.01) 100%)',
          }}>
            <button
              onClick={() => setShowDetails(!showDetails)}
              className="w-full flex items-center justify-between text-white font-bold text-sm"
            >
              <span className="flex items-center gap-2">
                <Package className="w-4 h-4 text-emerald-400" />
                {isAr ? 'محتويات الحزمة' : 'Package Contents'}
              </span>
              {showDetails ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>

            {showDetails && (
              <div className="mt-4 space-y-2">
                {(isAr ? config.contentsAr : config.contentsEn).map((item, i) => (
                  <div key={i} className="flex items-center gap-3 p-2 rounded-lg" style={{ background: 'rgba(255,255,255,0.03)' }}>
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="text-gray-300 text-sm">{item}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Features Grid */}
          <div className="grid grid-cols-2 gap-4 mb-6">
            {features.map((feature) => (
              <div
                key={feature.titleEn}
                className="rounded-2xl p-4 border border-white/5"
                style={{ background: 'rgba(255,255,255,0.03)' }}
              >
                <feature.icon className="w-6 h-6 text-emerald-400 mb-3" />
                <h4 className="text-white font-bold text-sm mb-1">
                  {isAr ? feature.titleAr : feature.titleEn}
                </h4>
                <p className="text-gray-500 text-xs leading-relaxed">
                  {isAr ? feature.descAr : feature.descEn}
                </p>
              </div>
            ))}
          </div>

          {/* Tech Stack */}
          <div className="rounded-2xl p-5 border border-white/10 mb-6" style={{
            background: 'linear-gradient(180deg, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0.01) 100%)',
          }}>
            <h3 className="text-white font-bold text-sm mb-4 flex items-center gap-2">
              <Cpu className="w-4 h-4 text-emerald-400" />
              {isAr ? 'التقنيات المستخدمة' : 'Tech Stack'}
            </h3>
            <div className="grid grid-cols-4 gap-3">
              {techStack.map((tech) => (
                <div
                  key={tech.nameEn}
                  className="text-center p-3 rounded-xl transition-all hover:scale-105 cursor-default"
                  style={{ background: 'rgba(255,255,255,0.05)' }}
                >
                  <tech.icon className="w-5 h-5 mx-auto mb-2" style={{ color: tech.color }} />
                  <div className="text-gray-300 text-[11px] font-medium">{tech.nameAr}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Installation Instructions */}
          <div className="rounded-2xl p-5 border border-white/10 mb-6" style={{
            background: 'linear-gradient(180deg, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0.01) 100%)',
          }}>
            <h3 className="text-white font-bold text-sm mb-4 flex items-center gap-2">
              <Terminal className="w-4 h-4 text-emerald-400" />
              {isAr ? 'خطوات التثبيت والتشغيل' : 'Installation & Setup'}
            </h3>
            <div className="space-y-3">
              {config.installSteps.map((step, idx) => (
                <div key={idx} className="flex items-start gap-3">
                  <span
                    className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0"
                    style={{ background: 'rgba(0,137,123,0.2)', color: '#00897B' }}
                  >
                    {idx + 1}
                  </span>
                  <div className="flex-1">
                    <p className="text-gray-400 text-sm mb-1.5">
                      {isAr ? step.descAr : step.descEn}
                    </p>
                    <code className="block px-3 py-2 rounded-lg text-xs text-emerald-300 font-mono" style={{
                      background: 'rgba(0,75,99,0.3)',
                      border: '1px solid rgba(0,137,123,0.2)',
                    }}>
                      {step.code}
                    </code>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Resume support notice */}
          <div className="rounded-xl p-4 border border-dashed border-white/10 mb-6" style={{
            background: 'rgba(255,255,255,0.02)',
          }}>
            <div className="flex items-start gap-3">
              <Zap className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-gray-300 text-sm font-semibold mb-1">
                  {isAr ? 'دعم استئناف التحميل' : 'Resume-Supported Downloads'}
                </p>
                <p className="text-gray-500 text-xs leading-relaxed">
                  {isAr
                    ? 'روابط التحميل تدعم استئناف التحميل (HTTP Range Requests). يمكنك استخدام مدير التحميل مثل IDM أو أمر wget -c لاستئناف التحميل المقطوع.'
                    : 'Download links support HTTP Range Requests for resume. Use a download manager like IDM or wget -c command to resume interrupted downloads.'}
                </p>
                <code className="inline-block mt-2 px-3 py-1.5 rounded-lg text-xs text-amber-300 font-mono" style={{
                  background: 'rgba(245,158,11,0.1)',
                  border: '1px solid rgba(245,158,11,0.2)',
                }}>
                  wget -c /api/download-project?type={'full'}
                </code>
              </div>
            </div>
          </div>

          {/* ── Prisma 7 Push Kit — owner/maintenance channel ── */}
          <div className="rounded-3xl p-6 border mb-6 relative overflow-hidden" style={{
            background: 'linear-gradient(180deg, rgba(245,158,11,0.09) 0%, rgba(0,75,99,0.05) 100%)',
            borderColor: 'rgba(245,158,11,0.3)',
          }}>
            <div className="absolute top-0 left-1/2 -translate-x-1/2 w-3/4 h-1 rounded-full" style={{
              background: 'linear-gradient(90deg, transparent, #F59E0B, transparent)',
              boxShadow: '0 0 20px rgba(245,158,11,0.4)',
            }} />

            <div className="flex items-center gap-4 mb-5 mt-1">
              <div className="w-16 h-16 rounded-2xl flex items-center justify-center shrink-0" style={{
                background: 'linear-gradient(135deg, rgba(245,158,11,0.25), rgba(217,119,6,0.2))',
                border: '1px solid rgba(245,158,11,0.35)',
              }}>
                <GitBranch className="w-8 h-8" style={{ color: '#F59E0B' }} />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-white font-bold text-xl">
                  {isAr ? 'حزمة دفع ترحيل Prisma 7' : 'Prisma 7 Migration Push Kit'}
                </h3>
                <p className="text-gray-400 text-sm" dir={direction}>
                  {isAr
                    ? 'فرع fix/p0-critical-repairs — 7 commits جاهزة للدفع من جهاز المالك'
                    : 'fix/p0-critical-repairs — 7 commits ready to push from the owner machine'}
                </p>
              </div>
            </div>

            {/* Facts grid */}
            <div className="grid grid-cols-4 gap-3 mb-5">
              <div className="text-center p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.05)' }}>
                <div className="text-gray-500 text-[10px] mb-1">{isAr ? 'الأساس' : 'Base'}</div>
                <code dir="ltr" className="text-white font-semibold text-xs font-mono">4d0536a</code>
              </div>
              <div className="text-center p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.05)' }}>
                <div className="text-gray-500 text-[10px] mb-1">{isAr ? 'الرأس الجديد' : 'New head'}</div>
                <code dir="ltr" className="text-white font-semibold text-xs font-mono">22417e5</code>
              </div>
              <div className="text-center p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.05)' }}>
                <div className="text-gray-500 text-[10px] mb-1">{isAr ? 'عدد الـ commits' : 'Commits'}</div>
                <div dir="ltr" className="text-white font-semibold text-sm">7</div>
              </div>
              <div className="text-center p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.05)' }}>
                <div className="text-gray-500 text-[10px] mb-1">{isAr ? 'الحجم' : 'Size'}</div>
                <div dir="ltr" className="text-white font-semibold text-sm">89.8 KB</div>
              </div>
            </div>

            {/* SHA-256 row */}
            <div className="flex items-center gap-2 p-3 rounded-xl mb-5" style={{
              background: 'rgba(0,75,99,0.3)',
              border: '1px solid rgba(245,158,11,0.2)',
            }}>
              <Shield className="w-4 h-4 shrink-0" style={{ color: '#F59E0B' }} />
              <span className="text-gray-500 text-[10px] shrink-0" dir={direction}>SHA-256</span>
              <code dir="ltr" className="flex-1 text-amber-300 text-[11px] font-mono truncate">{PUSH_KIT.sha256}</code>
              <button
                onClick={handleKitShaCopy}
                className="shrink-0 text-gray-400 hover:text-white transition-colors flex items-center gap-1 text-xs"
              >
                {kitCopied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {kitCopied ? (isAr ? 'تم!' : 'Copied!') : (isAr ? 'نسخ' : 'Copy')}
              </button>
            </div>

            {/* Download button */}
            <a
              href={PUSH_KIT.bundlePath}
              download={PUSH_KIT.bundleName}
              className="w-full py-4 rounded-2xl text-white font-bold text-base transition-all duration-300 flex items-center justify-center gap-3 active:scale-[0.98] no-underline"
              style={{
                background: 'linear-gradient(135deg, #B45309, #D97706)',
                boxShadow: '0 8px 32px rgba(217,119,6,0.3)',
              }}
            >
              <Download className="w-5 h-5" />
              <span>{isAr ? 'تنزيل حزمة Git Bundle' : 'Download Git Bundle'}</span>
            </a>

            {/* Links row */}
            <div className="mt-4 flex items-center justify-center gap-4 text-xs">
              <a
                href="/downloads/PUSH-INSTRUCTIONS.md"
                target="_blank"
                rel="noreferrer"
                className="text-gray-400 hover:text-white transition-colors no-underline flex items-center gap-1"
              >
                <ExternalLink className="w-3 h-3" />
                {isAr ? 'تعليمات الدفع الكاملة' : 'Full push instructions'}
              </a>
              <span className="text-gray-700">|</span>
              <a
                href="/downloads/SHA256SUMS"
                target="_blank"
                rel="noreferrer"
                className="text-gray-400 hover:text-white transition-colors no-underline flex items-center gap-1"
              >
                <Shield className="w-3 h-3" />
                SHA256SUMS
              </a>
            </div>

            {/* Collapsible: direct agent push — secure token ingestion OUTSIDE the chat */}
            <button
              onClick={() => {
                const next = !showTokenForm;
                setShowTokenForm(next);
                if (next) void checkTokenStored();
              }}
              className="w-full mt-5 flex items-center justify-between text-gray-300 hover:text-white font-semibold text-xs pt-4 border-t border-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <KeyRound className="w-4 h-4" style={{ color: '#F59E0B' }} />
                {isAr
                  ? 'بديل: ينفّذ الوكيل الدفع من صندوق العمل (توكن خارج المحادثة)'
                  : 'Alternative: the agent pushes from the workbench (token stays outside the chat)'}
              </span>
              {showTokenForm ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>

            {showTokenForm && (
              <div className="mt-4 rounded-xl p-4 space-y-3" style={{ background: 'rgba(10,22,40,0.45)', border: '1px solid rgba(255,255,255,0.08)' }}>
                <p className="text-gray-400 text-[11px] leading-relaxed" dir={direction}>
                  {isAr
                    ? 'أنشئ توكن GitHub من نوع Fine-grained محصورًا بمستودع nabdh-almadina فقط، بصلاحية «Contents: Read and write» حصرًا، وبانتهاء قصير (مثل 7 أيام)، ثم ألصقه هنا. لا تلصق أي توكن في المحادثة أبدًا — هذا النموذج هو القناة الوحيدة المقبولة.'
                    : 'Create a GitHub Fine-grained token scoped to the nabdh-almadina repository only, with just "Contents: Read and write" permission and a short expiry (e.g. 7 days), then paste it here. Never paste any token into the conversation — this form is the only accepted channel.'}
                </p>

                {tokenStored && tokenStatus !== 'saved' && (
                  <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-[11px]" style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)' }} dir={direction}>
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: '#34D399' }} />
                    <span className="text-emerald-300">
                      {isAr ? 'يوجد توكن مخزّن بالفعل بانتظار تنفيذ الدفع من الوكيل.' : 'A token is already stored and awaiting the agent push.'}
                    </span>
                  </div>
                )}

                <div className="flex gap-2" dir={direction}>
                  <input
                    type="password"
                    autoComplete="off"
                    dir="ltr"
                    value={tokenValue}
                    onChange={(e) => setTokenValue(e.target.value)}
                    placeholder="ghp_... / github_pat_..."
                    className="flex-1 px-3 py-2.5 rounded-lg text-xs font-mono text-white outline-none min-w-0"
                    style={{ background: 'rgba(10,22,40,0.7)', border: '1px solid rgba(255,255,255,0.1)' }}
                    aria-label={isAr ? 'توكن GitHub للدفع' : 'GitHub token for the push'}
                  />
                  <button
                    onClick={handleTokenSubmit}
                    disabled={tokenStatus === 'saving' || tokenStatus === 'checking' || tokenValue.trim().length < 20}
                    className="px-4 py-2.5 rounded-lg text-white font-bold text-xs transition-all active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                    style={{ background: 'linear-gradient(135deg, #B45309, #D97706)' }}
                  >
                    {tokenStatus === 'saving'
                      ? (isAr ? 'جارٍ الحفظ…' : 'Saving…')
                      : (isAr ? 'حفظ للدفع' : 'Save for push')}
                  </button>
                </div>

                {tokenStatus === 'saved' && (
                  <div className="flex items-start gap-2 px-3 py-2 rounded-lg text-[11px] leading-relaxed" style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)' }} dir={direction}>
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: '#34D399' }} />
                    <span className="text-emerald-300">
                      {isAr
                        ? `تم تخزين التوكن (يبدأ بـ ${tokenPrefix}…). أخبر الوكيل في المحادثة بكلمة واحدة مثل «نفّذ الدفع» — سيقرأ التوكن من الملف وقت التنفيذ فقط، يدفع دون force، ثم يحذف الملف فورًا. بعدها يمكنك إبطال التوكن من GitHub.`
                        : `Token stored (starts with ${tokenPrefix}…). Tell the agent in the chat a single word like “execute the push” — it reads the token from the file only at execution time, pushes without force, then deletes the file immediately. You can then revoke the token on GitHub.`}
                    </span>
                  </div>
                )}

                {tokenStatus === 'error' && (
                  <div className="px-3 py-2 rounded-lg text-[11px] font-mono" style={{ background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.25)' }} dir="ltr">
                    <span className="text-red-400">{tokenError}</span>
                  </div>
                )}

                <ul className="text-gray-500 text-[10px] leading-relaxed space-y-1 list-disc ps-4" dir={direction}>
                  <li>{isAr ? 'يُكتب في ملف خارج المستودع بصلاحية 0600 — لا يُلتزم أبدًا في Git.' : 'Written to a file outside the repository with 0600 permissions — never committed to Git.'}</li>
                  <li>{isAr ? 'لا يُطبع ولا يُسجّل في أي سجل؛ الرد يعرض أول 8 أحرف فقط.' : 'Never printed or logged anywhere; the response shows only the first 8 characters.'}</li>
                  <li>{isAr ? 'يُستخدم مرة واحدة للدفع فقط ثم يحذفه الوكيل فورًا.' : 'Used once for the push only, then immediately deleted by the agent.'}</li>
                </ul>
              </div>
            )}

            {/* Collapsible: commits + push commands */}
            <button
              onClick={() => setShowKit(!showKit)}
              className="w-full mt-5 flex items-center justify-between text-white font-bold text-sm pt-4 border-t border-white/10"
            >
              <span className="flex items-center gap-2">
                <Terminal className="w-4 h-4" style={{ color: '#F59E0B' }} />
                {isAr ? 'قائمة الـ commits السبعة وأوامر الدفع' : 'The 7 commits and push commands'}
              </span>
              {showKit ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>

            {showKit && (
              <div className="mt-4 space-y-4">
                <div className="space-y-2" dir="ltr">
                  {PUSH_KIT.commits.map((c) => (
                    <div key={c.sha} className="flex items-center gap-3 p-2 rounded-lg" style={{ background: 'rgba(255,255,255,0.03)' }}>
                      <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: '#F59E0B' }} />
                      <code className="text-emerald-300 text-[11px] font-mono shrink-0">{c.sha.slice(0, 8)}</code>
                      <span className="text-gray-300 text-xs truncate">{c.subject}</span>
                    </div>
                  ))}
                </div>

                <div className="rounded-xl p-4" style={{ background: 'rgba(0,75,99,0.25)', border: '1px solid rgba(245,158,11,0.2)' }}>
                  <p className="text-gray-300 text-xs font-semibold mb-3" dir={direction}>
                    {isAr ? 'من جهاز المالك بعد تنزيل الحزمة والتحقق من بصمتها:' : 'From the owner machine after downloading the bundle and verifying its fingerprint:'}
                  </p>
                  <div dir="ltr" className="space-y-2 text-left">
                    {[
                      'sha256sum fix-p0-prisma7-7commits-2026-12-22.bundle',
                      'git checkout fix/p0-critical-repairs',
                      'git rev-parse HEAD   # must equal 4d0536a477ac197c70350e7260443f0840763ad5',
                      'git fetch ./fix-p0-prisma7-7commits-2026-12-22.bundle fix/p0-critical-repairs',
                      'git merge --ff-only FETCH_HEAD',
                      'git rev-parse HEAD   # must equal 22417e5a0b7e23eb66d49c0ad51ab88157430b18',
                      'git push origin fix/p0-critical-repairs',
                    ].map((cmd, i) => (
                      <code key={i} className="block px-3 py-2 rounded-lg text-xs text-amber-200 font-mono" style={{
                        background: 'rgba(10,22,40,0.6)',
                        border: '1px solid rgba(255,255,255,0.08)',
                      }}>
                        {cmd}
                      </code>
                    ))}
                  </div>
                  <p className="text-gray-500 text-[11px] leading-relaxed mt-3" dir={direction}>
                    {isAr
                      ? 'دفع fast-forward خالص (0 خلف / 7 أمام) — لا force push، لا دمج، لا مساس بـ main، ولا حاجة لأي توكن داخل هذه المحادثة.'
                      : 'Pure fast-forward push (0 behind / 7 ahead) — no force push, no merge, main untouched, and no token is ever needed inside this conversation.'}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Last modified */}
          {fileInfo?.lastModified && (
            <p className="text-gray-600 text-xs text-center mb-4">
              <Clock className="w-3 h-3 inline-block me-1" />
              {isAr ? 'آخر تحديث: ' : 'Last updated: '}
              {new Date(fileInfo.lastModified).toLocaleDateString(isAr ? 'ar-LY' : 'en-US', {
                year: 'numeric', month: 'long', day: 'numeric',
              })}
            </p>
          )}
        </main>

        {/* Footer */}
        <footer className="py-5 text-center border-t border-white/5">
          <p className="text-gray-600 text-xs">
            {isAr ? 'نبض المدينة © 2026 — جميع الحقوق محفوظة' : 'City Pulse © 2026 — All rights reserved'}
          </p>
        </footer>
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatSpeed(bytesPerSecond: number): string {
  return formatBytes(bytesPerSecond) + '/s';
}
