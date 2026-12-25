/**
 * خطة حماية البيانات واستقرار بيئة التشغيل — نبض المدينة (Job ID: 575868)
 * Arabic RTL design document — docx skill, Recipe R1 (mirrored RTL), palette GO-1.
 * Sections: Cover (no page#) -> TOC (no footer) -> Body (Arabic from 1).
 */
/* eslint-disable @typescript-eslint/no-require-imports -- سكربت Node قديم بلا حزمة (CJS)، لا يغيَّر نمطه */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  Header, Footer, PageNumber, NumberFormat, AlignmentType, HeadingLevel,
  WidthType, BorderStyle, ShadingType, TableLayoutType, SectionType,
  TableOfContents, LevelFormat,
} = require("docx");
const fs = require("fs");

// ─── Palette GO-1 (Graphite Orange — proposals/plans) ───
const PAL = {
  bg: "1A2330", accent: "D4875A",
  titleColor: "FFFFFF", subtitleColor: "B0B8C0", metaColor: "90989F", footerColor: "687078",
  table: { headerBg: "D4875A", headerText: "FFFFFF", accentLine: "D4875A", innerLine: "DDD0C8", surface: "F8F0EB" },
};
const HEAD_COLOR = "1A2330";   // dark graphite for body headings
const BODY_COLOR = "1A1A1A";   // near-black body text (Profile A: pure black family)
const FONT = { ascii: "Arial", hAnsi: "Arial", cs: "Arial" };

const allNoBorders = {
  top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE },
  left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
  insideHorizontal: { style: BorderStyle.NONE }, insideVertical: { style: BorderStyle.NONE },
};
const noBorders = {
  top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE },
  left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
};

// ─── Arabic run helper (RTL + complex-script sizing) ───
function arRun(text, opts = {}) {
  return new TextRun({
    text,
    size: opts.size || 24,
    sizeComplexScript: true,
    rightToLeft: true,
    bold: !!opts.bold,
    boldComplexScript: !!opts.bold,
    italics: !!opts.italics,
    color: opts.color || BODY_COLOR,
    font: FONT,
  });
}
function latinRun(text, opts = {}) {
  return new TextRun({
    text,
    size: opts.size || 24,
    color: opts.color || BODY_COLOR,
    font: FONT,
    characterSpacing: opts.characterSpacing,
  });
}

// ─── Paragraph helpers ───
function P_BODY(text, opts = {}) {
  return new Paragraph({
    bidirectional: true,
    alignment: AlignmentType.JUSTIFIED,
    indent: { firstLine: 400 },
    spacing: { line: 312, after: 120 },
    children: [arRun(text, opts)],
  });
}
function P_HEAD(text, level) {
  const size = level === 1 ? 32 : level === 2 ? 28 : 24;
  const before = level === 1 ? 360 : level === 2 ? 260 : 200;
  return new Paragraph({
    heading: level === 1 ? HeadingLevel.HEADING_1 : level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3,
    bidirectional: true,
    alignment: AlignmentType.START,
    spacing: { before, after: 140, line: 312 },
    children: [arRun(text, { size, bold: true, color: HEAD_COLOR })],
  });
}
function P_LIST(text, ref) {
  return new Paragraph({
    numbering: { reference: ref, level: 0 },
    bidirectional: true,
    alignment: AlignmentType.START,
    spacing: { line: 312, after: 80 },
    children: [arRun(text, { size: 24 })],
  });
}
function P_CAPTION(text) {
  return new Paragraph({
    bidirectional: true,
    alignment: AlignmentType.START,
    keepNext: true,
    spacing: { before: 160, after: 100, line: 312 },
    children: [arRun(text, { size: 21, bold: true, color: HEAD_COLOR })],
  });
}

// ─── RTL table helpers ───
function tCell(text, opts = {}) {
  return new TableCell({
    bidirectional: true,
    children: [new Paragraph({
      bidirectional: true,
      alignment: opts.align || AlignmentType.START,
      spacing: { line: 312 },
      children: [arRun(text, { size: opts.size || 21, bold: opts.bold, color: opts.color || BODY_COLOR })],
    })],
    shading: opts.fill ? { type: ShadingType.CLEAR, fill: opts.fill } : undefined,
    margins: { top: 80, bottom: 80, left: 120, right: 120 },
    width: opts.width ? { size: opts.width, type: WidthType.PERCENTAGE } : undefined,
  });
}
function rtlTable(headerCells, rows, widths) {
  return new Table({
    visuallyRightToLeft: true,
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: PAL.table.accentLine },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: PAL.table.accentLine },
      left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: PAL.table.innerLine },
      insideVertical: { style: BorderStyle.NONE },
    },
    rows: [
      new TableRow({
        tableHeader: true, cantSplit: true,
        children: headerCells.map((t, i) => tCell(t, { bold: true, fill: PAL.table.headerBg, color: PAL.table.headerText, width: widths[i] })),
      }),
      ...rows.map((r, ri) => new TableRow({
        cantSplit: true,
        children: r.map((t, i) => tCell(t, { width: widths[i], fill: ri % 2 === 1 ? PAL.table.surface : undefined })),
      })),
    ],
  });
}

// ─── Cover title layout (adapted char width for Arabic script) ───
function splitTitleLines(title, charsPerLine) {
  if (title.length <= charsPerLine) return [title];
  const breakAfter = new Set([..."،؛:", ..."-_—–·/", ..." \t"]);
  const lines = [];
  let remaining = title;
  while (remaining.length > charsPerLine) {
    let breakAt = -1;
    for (let i = charsPerLine; i >= Math.floor(charsPerLine * 0.6); i--) {
      if (i < remaining.length && breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
    }
    if (breakAt === -1) {
      const limit = Math.min(remaining.length, Math.ceil(charsPerLine * 1.3));
      for (let i = charsPerLine + 1; i < limit; i++) {
        if (breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
      }
    }
    if (breakAt === -1) breakAt = charsPerLine;
    lines.push(remaining.slice(0, breakAt).trim());
    remaining = remaining.slice(breakAt).trim();
  }
  if (remaining) lines.push(remaining);
  if (lines.length > 1 && lines[lines.length - 1].length <= 2) {
    const last = lines.pop();
    lines[lines.length - 1] += " " + last;
  }
  return lines;
}
function calcTitleLayout(title, maxWidthTwips, preferredPt = 34, minPt = 24) {
  const charWidth = (pt) => pt * 12; // Arabic script: narrower than CJK (20)
  const charsPerLine = (pt) => Math.floor(maxWidthTwips / charWidth(pt));
  let titlePt = preferredPt, lines;
  while (titlePt >= minPt) {
    const cpl = charsPerLine(titlePt);
    if (cpl < 2) { titlePt -= 2; continue; }
    lines = splitTitleLines(title, cpl);
    if (lines.length <= 3) break;
    titlePt -= 2;
  }
  if (!lines || lines.length > 3) {
    lines = splitTitleLines(title, charsPerLine(minPt));
    titlePt = minPt;
  }
  return { titlePt, titleLines: lines };
}
function calcCoverSpacing(params) {
  const {
    titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0,
  } = params;
  const SAFETY = 1200;
  const usableHeight = pageHeight - marginTop - marginBottom - SAFETY;
  const titleHeight = titleLineCount * (titlePt * 23 + 200);
  const subtitleHeight = hasSubtitle ? (12 * 23 + 600) : 0;
  const englishLabelHeight = hasEnglishLabel ? (9 * 23 + 600) : 0;
  const metaHeight = metaLineCount * (10 * 23 + 100);
  const implicitParaHeight = 3 * 300;
  const contentHeight = titleHeight + subtitleHeight + englishLabelHeight + metaHeight + fixedHeight + implicitParaHeight;
  const remainingSpace = usableHeight - contentHeight;
  const safeRemaining = Math.max(remainingSpace, 400);
  const FOOTER_MIN = 800;
  const rawTop = Math.floor(safeRemaining * 0.45);
  const rawBottom = Math.floor(safeRemaining * 0.45);
  const bottomSpacing = Math.max(rawBottom, FOOTER_MIN);
  const topSpacing = Math.max(rawTop - Math.max(0, FOOTER_MIN - rawBottom), 400);
  const midSpacing = Math.max(safeRemaining - topSpacing - bottomSpacing, 0);
  return { topSpacing, midSpacing, bottomSpacing };
}

// ─── Recipe R1 (mirrored for RTL) ───
function buildCoverR1(config) {
  const P = config.palette;
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 34, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length, fixedHeight: 400,
  });
  const accentBar = { style: BorderStyle.SINGLE, size: 8, color: P.accent, space: 12 };
  const children = [];

  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));

  // English label (Latin, LTR run) with accent bottom border
  if (config.englishLabel) {
    children.push(new Paragraph({
      bidirectional: true,
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: P.accent, space: 8 } },
      children: [latinRun(config.englishLabel.split("").join(" "), { size: 18, color: P.accent, characterSpacing: 40 })],
    }));
  }

  // Main title lines (RTL, right-aligned via bidi)
  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      bidirectional: true,
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [arRun(titleLines[i], { size: titleSize, bold: true, color: P.titleColor })],
    }));
  }

  if (config.subtitle) {
    children.push(new Paragraph({
      bidirectional: true,
      indent: { left: padL }, spacing: { after: 800 },
      children: [arRun(config.subtitle, { size: 24, color: P.subtitleColor })],
    }));
  }

  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      bidirectional: true,
      indent: { left: padL + 200 }, spacing: { after: 80 },
      border: { right: accentBar },
      children: [arRun(line, { size: 24, color: P.metaColor })],
    }));
  }

  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));

  children.push(new Paragraph({
    bidirectional: true,
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: P.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      arRun(config.footerLeft || "", { size: 16, color: P.footerColor }),
      latinRun("                                        ", { size: 16, color: P.footerColor }),
      latinRun(config.footerRight || "", { size: 16, color: P.footerColor }),
    ],
  }));

  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill: P.bg }, borders: noBorders,
        children,
      })],
    })],
  })];
}

// ═══════════════ BODY CONTENT ═══════════════
const body = [];

// 1. الملخص التنفيذي
body.push(P_HEAD("1. الملخص التنفيذي", 1));
body.push(P_BODY("تؤسس هذه الوثيقة خطة موحدة لحماية بيانات مشروع نبض المدينة واستقرار بيئة تشغيله، استناداً إلى التقرير النهائي للتحقيق التوثيقي الصادر بتاريخ 2026-12-17 ومراجعة المالك بتاريخ 2026-12-18. أثبت التحقيق بالأدلة الملفية والأزمنة أن بيئة التشغيل الحالية زائلة البيانات: تُمحى قاعدة SQLite المحلية db/custom.db مع كل تدوير للبيئة لأنها مستثناة من التتبع في Git، ثم ينشئ سكربت التهيئة قاعدة جديدة فارغة عبر أمر bun run db:push دون أي اكتشاف أو تنبيه، فيما لا يُولَّد عميل Prisma الخاص بـ PostgreSQL عند الإقلاع أصلاً فتعطل نقطة المطابقة المالية بخطأ 500 بعد كل تدوير حتى تدخل يدوي. كما انهارت خدمة المزامنة والبنية التحتية للإشعارات الفورية لغياب JWT_SECRET من بيئة الإقلاع الحالية. والنتيجة الحاكمة التي أقرها تقرير المالك: نجاح دورة المطابقة لا يثبت سلامة البيانات، بل يثبت فقط أن المجدول استطاع فحص قاعدة فارغة."));
body.push(P_BODY("تحصر الخطة أربعة محاور مترابطة: أولاً اعتماد مصدر دائم لبيانات المشروع عبر دراسة مسارين معلنين (قاعدة بيانات مُدارة، أو استمرار SQLite على تخزين دائم مؤهل) دون اختيار مسبق قبل مراجعة بنية المشروع والبيئة المستهدفة؛ ثانياً منع إنشاء قاعدة فارغة دون اكتشاف وتنبيه عبر بوابة إقلاع صريحة؛ ثالثاً ضمان توليد عملاء Prisma عند الإقلاع وفق الحل A المقبول مبدئياً مع آلية تحقق تتجاوز مجرد وجود المجلدين إلى التحقق من توافق المخرجات مع المخططات الحالية؛ رابعاً ضمان استمرارية المجدول والخدمات المصغرة وسجلات التشغيل على التخزين الدائم. وتحدد الوثيقة لكل محور معايير القبول والاختبارات وخطة التراجع، وتقرن كل تنفيذ ببوابة اعتماد صريحة، بما في ذلك الاعتماد على إيداع أي تعديل في Git لأن ما ليس مودعاً يضيع عند التدوير الأول. لا تتضمن هذه الوثيقة أي تعديل على المشروع، ولا تمنح أي اعتماد للإنتاج أو الدمج أو النشر."));

// 2. الخلفية والنطاق والقيود
body.push(P_HEAD("2. الخلفية والنطاق والقيود", 1));
body.push(P_HEAD("2.1 الخلفية والأساس الوثائقي", 2));
body.push(P_BODY("استند هذا التصميم إلى تحقيق قرائي شامل نُفذ بتاريخ 2026-12-17 فحص دورة حياة البيئة بالكامل: سكربتات التهيئة في مجلد .zscripts، وإعدادات Git والتتبع، وأزمنة الملفات (Birth وModify)، ومحتوى قاعدة البيانات بإحصاءات قرائية، وسجلات الخدمات المصغرة، ومحتوى نسخة repo.tar على التخزين الدائم بقائمة محتويات قرائية فقط. وقد رُصد تدويران متتاليان للبيئة أثناء التحقيق (عند 18:49Z ثم 22:50Z) ما أتاح إثبات السلوك مرتين بدلاً من الاستنتاج النظري. كما وثق التقرير أن الظاهرة نفسها سابقة: وثيقة التقارير الداخلية للمشروع سجلت فقدان العميل المولد وخطأ 500 على كل المسارات في 2026-12-15، أي أن المشكلة متكررة مؤكدة لا حدثاً معزولاً."));
body.push(P_BODY("وقد ختم المالك مراجعته بحكم أساسي صريح: لا ينبغي اعتماد بيئة التشغيل الحالية بيئةً لحفظ بيانات المشروع بصورة مستمرة، وأن مشكلة Prisma ليست سوى السطح الظاهر لمشكلة أعمق في زوال البيانات. لذلك أعاد المالك ترتيب الأولويات بحيث تتصدر سلامة البيانات استقرار الإقلاع، وطالب بوثيقة تصميم موحدة تسبق أي تنفيذ، وهي هذه الوثيقة."));
body.push(P_HEAD("2.2 النطاق والحدود", 2));
body.push(P_BODY("تغطي الخطة بيئة التشغيل الحالية بجذرها القابل للتدوير وخدماتها المصغرة الخمس ودورة حياة الإقلاع كاملة من استعادة snapshot حتى جاهزية الخدمات، إضافة إلى مسارَي التخزين الدائم المرصودَين داخل المشروع (مجلد upload و مجلد /home/sync المركبين على تخزين OSS عبر ossfs). ولا تغطي الخطة بنية الإنتاج الخارجية على Supabase لعدم اتصالها بهذه البيئة أصلاً (لا يوجد SUPABASE_DATABASE_URL في متغيرات البيئة)، ولا طبقات واجهة المستخدم، ولا أي قرارات تسعيرية أو مالية تشغيلية. أما القيود الحاكمة فهي: لا تنفيذ لأي بند دون اعتماد صريح منفصل لكل بند؛ وتحديث تعليمات مهام cron يعد تغييراً في سلوك التشغيل يستلزم موافقة صريحة كذلك؛ ولا أسرار في Git إطلاقاً؛ ولا Commit أو Push أو Deploy دون ترخيص خاص؛ وكل الاختبارات الهدامة تُنفذ في بيئات معزولة على نسخ تجريبية لا على بيانات تشغيل."));
body.push(P_HEAD("2.3 خلاصة الأدلة والحكم عليها", 2));
body.push(P_BODY("يعرض الجدول التالي المواضع الثمانية التي أقرها المالك كأحكام مثبتة أو غير قابلة للتحقق، وهي الأساس الذي تُبنى عليه محاور الخطة الأربعة. وقد أضيف عمود الدليل المرجعي لربط كل حكم بمصدره الملفي في الملحق (الفصل الثامن)."));
body.push(P_CAPTION("الجدول 1: خلاصة الأدلة المثبتة وحكمها"));
body.push(rtlTable(
  ["المسألة", "النتيجة", "الحكم", "الدليل المرجعي"],
  [
    ["مسار قاعدة البيانات", "ثابت ولم يتغير بين التشغيلات", "مثبت", "ملف .env ومتغيرات البيئة، كل دورات المطابقة"],
    ["تخزين db/custom.db", "داخل الجذر overlay غير الدائم", "مثبت", "أمر mount ووقت ميلاد الملف"],
    ["إعادة إنشاء القاعدة", "db:push عند كل إقلاع", "مثبت", "سكربت .zscripts/dev.sh وغياب جدول الترحيلات"],
    ["فقدان القاعدة عند التدوير", "تكرر في تدويرين مرصودين", "مثبت", "أزمنة الميلاد 18:49Z و22:50Z يوم 2026-12-17"],
    ["نسخ احتياطية للقاعدة", "لم يُعثر على أي آلية", "مثبت ضمن نطاق البحث", "فحص قائمة repo.tar ومسارات المشروع"],
    ["توليد عميل PostgreSQL", "غير مضمون عند الإقلاع", "مثبت", "dev.sh يولد عميل sqlite فقط عبر db:push"],
    ["دورة المجدولة بعد التدوير", "فشلت بخطأ HTTP 500", "مثبت", "سجل الخدمة 22:51:24Z وسجل الخادم"],
    ["سلامة البيانات التاريخية", "لا توجد أدلة كافية", "غير قابل للتحقق", "تصريح صريح في تقرير التحقيق"],
  ],
  [22, 30, 18, 30]
));
body.push(P_BODY("ومما يلزم تثبيته هنا صراحة: تمييز المالك بين بناء بنية قاعدة البيانات بنجاح والمحافظة على بياناتها؛ فالأول يتحقق فعلاً في كل تدوير، والثاني لم يتحقق قط. ولا يجوز اعتبار أمر db:push آلية نسخ احتياطي أو استعادة بيانات بأي حال، ولا اعتبار دليل بيانات PostgreSQL القديم في v511-sandbox قاعدة إنتاجية أو نسخة قابلة للاستعادة لمجرد وجود ملفات فيه، فمحتواه لم يُفحص."));

// 3. المحور الأول
body.push(P_HEAD("3. المحور الأول: اعتماد مصدر دائم لبيانات المشروع", 1));
body.push(P_HEAD("3.1 الوضع الراهن المثبت", 2));
body.push(P_BODY("البيئة الحالية تصلح للاختبار والكشف فقط ولا تصلح للاحتفاظ: القاعدة الرئيسية داخل الجذر القابل للتدوير، ومجلد db مستثنى من التتبع بسطر db/*.db في ملف .gitignore، والاستعادة تعيد الملفات المتتبعة بأزمنتها بينما تمحو المستثناة، ثم يعيد سكربت التهيئة بناء البنية فارغة. النتيجة العملية الموثقة: أي طلبات أو مخزون أو مستخدمين ينشأون بين تدويرين يفقدون جميعاً عند التدوير التالي، ولا توجد أي آلية نسخ احتياطي أو استعادة للقاعدة المحلية، بينما تنجو صور الكود فقط (الالتزامات المنتظمة في Git ونسخة repo.tar التي فُحصت قرائياً وأثبت أنها تستثني ملفات القاعدة والمولدات وحزم الاعتماديات)."));
body.push(P_HEAD("3.2 المسار الأول: قاعدة بيانات مُدارة", 2));
body.push(P_BODY("هذا المسار ينقل مصدر الحقيقة إلى خدمة PostgreSQL مُدارة خارج الحاوية، وأقرب مرشح معماري هو Supabase لكونه معتمداً في وثائق البنية الرسمية للمشروع (قرار معماري واحد بتبني Next.js وSupabase في قاعدة كود واحدة) ولأن ملف جودة المشروع يحدد أهداف الاسترداد (RTO أربع ساعات وRPO ربع ساعة) على أساس إدارة Supabase مع طوابق استعادة PITR وتصريح صريح بأن تدريب الاستعادة معلق حتى الآن. متطلبات تفعيل المسار: توفير رابط الاتصال عبر حقن آمن في بيئة المنصة لا في ملفات متتبعة، وتفعيل النسخ الاحتياطي وسياسات الوصول، وتنفيذ تدريب استعادة موثق يثبت تحقيق أهداف الاسترداد أو تعديلها بقرار معلل، مع ملاحظة أن الكود يدعم هذا المسار جاهزاً عبر فرع Supabase في ملف طبقة البيانات دون تعديل الكود. يقضي هذا المسار جذرياً على مشكلة الزوال لأن الحفظ يخرج من دائرة التدوير كلها."));
body.push(P_HEAD("3.3 المسار الثاني: استمرار SQLite على تخزين دائم", 2));
body.push(P_BODY("يربط هذا المسار ملف القاعدة بمسار ينجو من التدوير (المساران المرصودان: upload و/home/sync عبر ossfs). وقد أقر المالك مبدئياً أن بقاء هذا المجلد عبر التدوير مثبت، لكنه شدد على أن التخزين عبر ossfs لا يكفي وحده لإثبات ملاءمته لقاعدة SQLite، خصوصاً في القفل والتزامن والكتابة الذرية؛ فأنظمة الملفات عبر FUSE قد لا تدعم إلحاقاً موثوقاً أو أقفالاً شبيهة بالنظام المحلي، وسلوك ملفات WAL والجوانب المساعدة عبر الشبكة غير مجرب هنا. لذلك يُقبل هذا المسار فقط بعد اجتياز حِزَم اختبارات مقصودة على نسخة تجريبية: اختبار كتابة متزامنة من عميلين، واختبار إلحاق وتحديث متكرر تحت حمل، واختبار انقطاع مفاجئ أثناء كتابة ثم إعادة فتح وفحص سلامة، واختبار نسخ احتياطي واستعادة كاملة للملف. ولا يُعد أي من هذه الاختبارات منفذاً بموجب هذه الوثيقة."));
body.push(P_HEAD("3.4 مصفوفة معايير القرار بين المسارين", 2));
body.push(P_BODY("القاعدة الحاكمة من المالك: لا يُختار أحد المسارين قبل مراجعة بنية المشروع والبيئة المستهدفة. يعرض الجدول التالي معايير المقارنة وموقع كل مسار منها بوصفها مدخلات قرار لا قرارات، وعلى المالك تحديد الأوزان والنظر في البيئة المستهدفة قبل البت."));
body.push(P_CAPTION("الجدول 2: مصفوفة معايير القرار بين المسارين"));
body.push(rtlTable(
  ["المعيار", "قاعدة مُدارة (PostgreSQL)", "استمرار SQLite"],
  [
    ["توافق البنية المعتمدة", "متسق مع قرارات البنية الرسمية وملف الجودة", "يحافظ على الوضع الحالي دون تغيير محرك"],
    ["الصمود أمام التدوير", "جذري: الحفظ خارج الحاوية كلياً", "مشروط باجتياز اختبارات التخزين الدائم"],
    ["القفل والتزامن", "ضمانات محرك قواعد بيانات كامل", "يعتمد على سلوك ossfs غير المثبت"],
    ["النسخ الاحتياطي والاستعادة", "PITR ونسخ مدارة جاهزة، ويستلزم تدريب استعادة", "يتطلب بناء آلية يدوية كاملة من الصفر"],
    ["الأسرار والتكوين", "رابط اتصال يُحقن من بيئة آمنة", "مسار ملف فقط دون أسرار إضافية"],
    ["أثر التعديل على الكود", "شبه صفري: فرع العميل موجود جاهزاً", "شبه صفري: تغيير DATABASE_URL فقط"],
    ["كلفة التشغيل والصيانة", "اشتراك خدمة مدارة ومراقبة خارجية", "صفر نقدية لكن عبء اختبار وصيانة يدوي"],
  ],
  [24, 40, 36]
));
body.push(P_HEAD("3.5 معايير القبول والاختبارات وخطة التراجع", 2));
body.push(P_BODY("معايير قبول المحور الأول: بقاء بيانات مرجعية مقصودة عبر تدوير كامل للبيئة دون فقد؛ وتدريب استعادة ناجح موثق يثبت تحقيق أهداف الاسترداد المعتمدة أو تعديلها بقرار معلل؛ وتوثيق مصدر الحقيقة الواحد للبيانات في وثائق البنية؛ وإصدار تقرير مطابقة يصنف البيئة صراحة دائمةً أو زائلة البيانات بعد أي تحول."));
body.push(P_LIST("اختبار البقاء: كتابة سجلات مرجعية معدودة بعلامة مميزة في بيئة معزولة، ثم تدوير كامل، ثم التحقق من بقائها وسلامتها بالعد والمطابقة.", "tests-ax1"));
body.push(P_LIST("اختبار الاستعادة: استعادة نسخة احتياطية إلى بيئة معزولة والتحقق من اكتمال البيانات ووقت الاسترداد مقارنة بالهدف المعتمد.", "tests-ax1"));
body.push(P_LIST("اختبار الملاءمة (لمسار SQLite فقط): القفل والتزامن والكتابة الذرية وسلوك WAL عبر ossfs كما هو مفصل في 3.3، بمعدلات نجاح معلنة مسبقاً.", "tests-ax1"));
body.push(P_BODY("خطة التراجع للمحور الأول: عودة DATABASE_URL إلى القيمة المحلية الحالية وإعادة بناء البنية المحلية بأمر db push، مع إبقاء البيئة القائمة قيد التشغيل حتى نجاح التبديل كاملاً، وتوثيق أي بيانات نشأت أثناء فترة التجربة وقرار نقلها أو تجاهلها بقرار صريح من المالك."));

// 4. المحور الثاني
body.push(P_HEAD("4. المحور الثاني: منع إنشاء قاعدة فارغة دون اكتشاف وتنبيه", 1));
body.push(P_HEAD("4.1 المشكلة المثبتة", 2));
body.push(P_BODY("سكربت التهيئة الرسمي ينفذ أمر db:push كخطوة ثابتة في كل إقلاع دون تمييز بين حالتين جوهريتين: إقلاع فوق قاعدة معمرة أو إقلاع فوق غياب كامل للملف. وفي الحالة الثانية تنشأ قاعدة جديدة فارغة بصمت، فيقلع الخادم والخدمات كلها فوقها ويبدو النظام سليماً من الخارج، بينما كل استعلامات البيانات تعيد فراغاً. وهذا النمط صامت خصوصاً في بيئة مالية: نجاح فحص الصحة والاستجابة 200 لا يعني وجود بيانات، وقد رُصد ذلك حرفياً في تدويرين خلال يوم واحد حيث وُلد الملف في الثانية 38 من التهيئة بثمانمئة وسبعة وتسعين ألف بايت من البنية وصفر من البيانات."));
body.push(P_HEAD("4.2 التصميم المقترح: بوابة إقلاع للكشف والتنبيه", 2));
body.push(P_BODY("يقتصر التصميم على إضافة بوابة إقلاع من خطوتين قبل بدء خادم التطوير، دون تغيير أي منطق بيانات: الخطوة الأولى فحص حالة القاعدة عند الإقلاع بقراءة عدد صفوف جداول مرجعية قليلة (المستخدمون والطلبات والمنتجات) وتصنيف الحالة إلى ثلاث: قاعدة معمرة، أو قاعدة جديدة فارغة الحديثة الإنشاء (ملف مولود لحظة التهيئة وجداول صفرية)، أو غياب كلي. الخطوة الثاني تفاعل حسب الوضع: عند الكشف عن حالة فارغة حديثة يُسجل تنبيه صريح في سجل الإقلاع ويُرفع علم في تقرير المطابقة بكود جديد مقترح REC-09 من صنف تحذيري بعنوان قاعدة فارغة حديثة الإنشاء، وفي وضع الإنتاج يُمنع الإقلاع كلياً إلا بمتغير تصريح صريح بقيمة ALLOW_EMPTY_DB=1 وفق مبدأ الإغلاق الآمن، أما في بيئة التطوير فيكتفي التنبيه الصريح مع إظهار الحالة في نقطة فحص الصحة حتى يراها أي مستخدم أو آلية مراقبة دون بحث."));
body.push(P_BODY("ويستوفى بذلك مطلب المالك: منع إنشاء قاعدة فارغة دون اكتشافها والتنبيه إليها، مع بقاء بناء البنية عبر db:push قائماً كما هو لأنه سلوك سليم ذاته، والتعديل في التصرف مع الحالة الصامتة لا في البناء. التنفيذ يتطلب تعديل سكربت الإقلاع المتتبع في Git بإيداع مصرح به، والبديل التشغيلي المؤقت: إدراج فحص يدوي في تعليمات مهمة cron عند كل دورة (يحتاج موافقة كذلك)."));
body.push(P_HEAD("4.3 معايير القبول والاختبارات وخطة التراجع", 2));
body.push(P_BODY("معايير القبول: كشف كامل لحالات القاعدة الفارغة الحديثة في بيئة محاكاة؛ صفر إنذارات كاذبة عند الإقلاع فوق قاعدة معمرة؛ زمن إقلاع إضافي ضمن ثوانٍ معدودة؛ توثيق السلوك كاملاً في دليل التشغيل."));
body.push(P_LIST("محاكاة تدوير ثم إقلاع: يجب أن يظهر التنبيه وأن يُرفع علم REC-09 في تقرير المطابقة التالي.", "tests-ax2"));
body.push(P_LIST("إقلاع فوق قاعدة معمرة: يجب ألا يظهر أي تنبيه وأن تُصنف الحالة معمرة.", "tests-ax2"));
body.push(P_LIST("محاولة إقلاع بوضع الإنتاج فوق قاعدة فارغة دون متغير التصريح: يجب أن يُمنع الإقلاع برسالة صريحة.", "tests-ax2"));
body.push(P_BODY("خطة التراجع: إزالة خطوات البوابة من سكربت الإقلاع والعودة إلى السلوك الحالي الموثق، بأثر جانبي صفري لأن البوابة قراءة فقط ولا تمس البيانات."));

// 5. المحور الثالث
body.push(P_HEAD("5. المحور الثالث: ضمان توليد Prisma عند الإقلاع", 1));
body.push(P_HEAD("5.1 خلفية المشكلة وسجلها التاريخي", 2));
body.push(P_BODY("ملف طبقة البيانات يستورد العميلين كليهما استيراداً ساكناً على مستوى الوحدة، لذا فإن غياب مجلد العميل المولد لـ PostgreSQL يفشل أي مسار يعتمد طبقة البيانات حتى لو كان التشغيل الفعلي على SQLite. والسبب الجذري موثق من مصدر المنصة ذاته: سكربت التهيئة ينفذ db:push الذي يولد عميل المخطط الافتراضي sqlite فقط ولا يولد عميل المخطط الثاني إطلاقاً، والمسار الوحيد الذي يولدهما معاً هو أمر التوليد اليدوي أو البناء. الظاهرة موثقة منذ 2026-12-15 في تقارير المشروع، وأعيد إنتاجها مرتين في تدويرات 2026-12-17، وأثرها المرصود: فشل نقطة المطابقة المالية بخطأ 500 بعد كل تدوير حتى تدخل يدوي بإعادة التوليد، مع تسجيل المجدولة فشل HTTP 500 في دورتها الأولى بعد كل تدوير."));
body.push(P_HEAD("5.2 التصميم التفصيلي للحل A وآلية ختم التوافق", 2));
body.push(P_BODY("اعتُمد مبدئياً الحل A بترشيح المالك: توليد شرطي قبل تشغيل خادم التطوير بدلاً من إعادة هندسة طبقة البيانات، بشرط صريح ألا يُعتبر مجرد وجود المجلدين دليلاً على صحة المخرجات أو توافقها مع المخططات الحالية. لذلك يحدد التصميم بوابة من أربع خطوات في بداية سكربت dev قبل أمر next dev: أولها فحص وجود مجلدي العميلين؛ وثانيها التحقق من التوافق عبر ملف ختم يُكتب عند كل توليد ناجح ويحفظ بصمة كل من ملفي المخططين، فإذا غاب الختم أو اختلفت البصمة عن المخططات الحالية عُد التوليد لازمًا؛ وثالثها تنفيذ أمر التوليد الرسمي عند الحاجة فقط مع فحص رمز الخروج؛ ورابعها منع بدء الخادم كلياً عند فشل التوليد برسالة صريحة وفق مبدأ الإغلاق الآمن بدلاً من إقلاع معطل داخلياً. ومسار البناء لا يحتاج ازدواجاً لأنه يولد العميلين أصلاً، ويكتفي التحقق فيه من الختم قبل البناء."));
body.push(P_BODY("وتستوفى بذلك شروط المالك الخمس نصاً: التحقق من وجود العميلين، والتحقق من نجاح التوليد عند الحاجة، ومنع تشغيل الخادم إذا فشل التوليد، واختبار أوامر dev وbuild وstart، واختبار إعادة التشغيل بعد فقدان المجلدات المولدة. وقيدين حاكمان يثبتان هنا: أولاً التعديل في سكربت dev داخل ملف متتبع يتطلب موافقة صريحة وإيداعاً، لأن ما ليس مودعاً يضيع عند التدوير الأول ويصير الإصلاح زائلاً بذاته؛ وثانياً البديل التشغيلي الصفري المتمثل في إدراج خطوة التوليد في تعليمات مهمة cron هو أيضاً تغيير في سلوك التشغيل يحتاج موافقة صريحة على حد قول المالك."));
body.push(P_HEAD("5.3 معايير القبول والاختبارات وخطة التراجع", 2));
body.push(P_BODY("معايير القبول: إقلاع ناجح لأمر dev بعد تدوير محاكى دون أي تدخل يدوي؛ كشف التوليد اللازم عند تعديل أي مخطط عبر اختلاف الختم؛ منع فعلي للإقلاع عند فشل توليد محرض؛ وصفر حالات 500 عبر ثلاثة تدويرات محاكاة متتالية."));
body.push(P_LIST("dev من حالة نظيفة بعد حذف مجلدي التوليد في بيئة معزولة: يجب أن يولد ثم يقلع بنجاح.", "tests-ax3"));
body.push(P_LIST("build كامل ثم start فوق حزمة البناء: يجب أن ينجحا دون تغيير سلوكهما الحالي.", "tests-ax3"));
body.push(P_LIST("تعديل تجريبي لمخطط في بيئة معزولة: يجب أن يكتشفه اختلاف الختم ويولد من جديد.", "tests-ax3"));
body.push(P_LIST("فشل توليد محرض: يجب أن يمنع الإقلاع برسالة صريحة لا أن يقلع معطوباً.", "tests-ax3"));
body.push(P_BODY("خطة التراجع: استعادة سطر dev الأصلي من Git بإعادة سطر واحد، بأثر جانبي شبه صفري، مع بقاء الإجراء التشغيلي اليدوي البديل متاحاً في أثناء أي تراجع."));

// 6. المحور الرابع
body.push(P_HEAD("6. المحور الرابع: استمرارية المجدول والخدمات المصغرة وسجلات التشغيل", 1));
body.push(P_HEAD("6.1 سجل دورات المطابقة الدائم", 2));
body.push(P_BODY("حالة المجدولة اليوم ذاكرة فقط تُصفَّر عند كل إعادة تشغيل، وسطرها في سجل الخدمة يُمحى مع كل تدوير لأنه ملف سجلات مستثنى، فلا يبقى أي أثر تاريخي لدورات المطابقة على القرص. التصميم المقترح: ملف JSON صغير لكل دورة على المسار الدائم الوحيد المرصود داخل المشروع تحت مجلد upload في مسار مخصص للدورات، بحقول معرف الدورة ووقت البدء والانتهاء ومدتها وحالة التنفيذ ورمز HTTP وعدد السجلات المفحوصة وملخص الفروقات بالخطورة والأكواد والإجماليات ومرجع الدورة السابقة وحالتها. وسبب اختيار ملف لكل دورة بدل إلحاق سطور في ملف واحد: قيود ossfs المعروفة على الإلحاق والكتابة الذرية عبر FUSE، فالكتابة ككائن جديد في كل دورة أضمن وأبسط تراجعاً. والبديل الصفري بلا أي كود: إدراج جلب حالة الدورة الأخيرة في تعليمات مهمة cron ليتضمن كل تقرير في المحادثة مرجع الدورة السابقة، فتصير المحادثة نفسها السجل الدائم المؤقت حتى اعتماد الحل الكامل، وهو تغيير في سلوك التشغيل يحتاج موافقة كذلك."));
body.push(P_HEAD("6.2 خدمة المزامنة وحقن JWT_SECRET", 2));
body.push(P_BODY("انهارت خدمة المزامنة عند الإقلاع الأخير برمي استثناء صريح لغياب JWT_SECRET من البيئة، وعملها هو قناة الإشعارات الفورية عبر WebSocket وتنبيهات الطلبات اللحظية للمستخدمين ولوحة الإدارة، فتوقفها يعطل وظائف التواصل اللحظية كلها وهو مستقل كلياً عن مشكلة Prisma وقاعدة البيانات. التصميم المقترح وفق توجيه المالك: حقن السر من إعدادات البيئة الآمنة للمنصة وليس من ملف .env المتتبع تاريخياً في Git، مع فحص وجود السر وطوله الأدنى قبل تشغيل الخدمة ورسالة فشل واضحة، وتعريف منفذ صريح مخصص للخدمة بدل الافتراضي المتعارض أصلاً مع منفذ المجدولة، وتوثيق الخدمة في دليل التشغيل بوصفها خدمة حجة أثراً على وظائف المستخدم النهائي."));
body.push(P_HEAD("6.3 الخدمات المصغرة وأثر توقف كل خدمة", 2));
body.push(P_BODY("حدد التحقيق الخدمات المصغرة الخمس التي تديرها المنصة تلقائياً عند كل تدوير، وأثر توقف كل منها على العمليات. يعرض الجدول التالي التصنيف بوصفه مدخلاً لقرار أولويات المراقبة، مع ملاحظة أن خدمة المزامنة هي الأعلى أثراً على المستخدم النهائي، وأن توقف المجدولة يفقد الكشف الدوري فقط دون أي أثر مالي مباشر لأن دورة المطابقة كشف لا إصلاح أصلاً."));
body.push(P_CAPTION("الجدول 3: الخدمات المصغرة ومنافذها وأثر توقفها"));
body.push(rtlTable(
  ["الخدمة", "المنفذ", "الوظيفة", "أثر التوقف"],
  [
    ["dev-watchdog", "3199", "مراقبة خادم التطوير وإعادة تشغيله تلقائياً عند السقوط", "فقدان الحماية من الانهيارات الصامتة"],
    ["sync-service", "يُعرَّف صراحة", "إشعارات فورية WebSocket للطلبات والمستخدمين", "انقطاع كامل للتنبيهات اللحظية — الأعلى أثراً"],
    ["recon-scheduler", "3004", "المطابقة الدورية للدفعات كل ربع ساعة", "فقدان الكشف الدوري، دون أثر مالي مباشر"],
    ["ezonepay-mock", "3040", "محاكاة بوابة الدفع لبيئة الاختبار", "تعطل اختبارات الدفع فقط، لا يمس التشغيل"],
    ["download-service", "3031", "تجهيز حزم تنزيل المشروع", "فقدان خدمة التنزيل فقط"],
  ],
  [20, 14, 34, 32]
));
body.push(P_HEAD("6.4 معايير القبول والاختبارات وخطة التراجع", 2));
body.push(P_BODY("معايير القبول: سجل دورة كامل يبقى بعد تدوير محاكى ويُقرأ بنجاح ويحتوي مرجع الدورة السابقة؛ وكل خدمة مصغرة تعلن منفذها وحالتها في نقطة فحص صحة موحدة؛ وانطلاق خدمة المزامنة يفشل برسالة صريحة عند غياب السر وينجح عند حقنه في بيئة معزولة."));
body.push(P_LIST("تدوير محاكى ثم جلب سجل الدورات: يجب أن يظهر آخر سجلين على الأقل ببياناتهما كاملة.", "tests-ax4"));
body.push(P_LIST("إقلاع نظيف للخدمات الخمس: يجب أن تستجيب نقاط فحص الصحة الخمس وتعلن منافذها الصحيحة.", "tests-ax4"));
body.push(P_LIST("تشغيل خدمة المزامنة بسر محقن في بيئة معزولة: يجب أن تنجح وتستقبل اتصالاً اختبارياً.", "tests-ax4"));
body.push(P_BODY("خطة التراجع: عودة السجل إلى الذاكرة فقط بحذف خطوة الكتابة الدائمة، وعودة إعدادات خدمة المزامنة إلى ما قبل التغيير، وكلاهما بإجراء عكسي موثق في دليل التشغيل."));

// 7. خطة التنفيذ والأولويات
body.push(P_HEAD("7. خطة التنفيذ والأولويات والاعتمادات المطلوبة", 1));
body.push(P_BODY("رتّب المالك الأولويات بحيث تتصدر سلامة البيانات استقرار الإقلاع، واعتمدت هذه الوثيقة الترتيب نفسه كما يلي، مع تحديد نوع الاعتماد المطلوب لكل بند بوصفه بوابة لا تنفذ دونها. ويلفت إلى أن أي تعديل غير مودع في Git يضيع عند التدوير الأول، فالإيداع المصرح به شرط بنائي لدوام أي إصلاح لا تفصيل إجرائي، وأن لا اعتماد جديد للإنتاج أو الدمج أو النشر يُمنح بموجب هذه الوثيقة."));
body.push(P_CAPTION("الجدول 4: الأولويات وبوابات الاعتماد"));
body.push(rtlTable(
  ["الأولوية", "الموضوع", "الطبيعة", "الاعتماد المطلوب"],
  [
    ["P0", "تحديد مصدر البيانات الدائم ومنع فقدانها", "تحقيق وقرار معماري", "قرار مالك بين المسارين بعد مراجعة البنية والبيئة المستهدفة"],
    ["P0", "معالجة إنشاء قاعدة فارغة عند الإقلاع", "بوابة كشف وتنبيه (المحور 2)", "موافقة على التعديل وإيداعه في Git"],
    ["P0", "إصلاح توليد Prisma للعميلين", "الحل A مع ختم التوافق (المحور 3)", "موافقة على التعديل وإيداعه في Git"],
    ["P1", "معالجة JWT_SECRET لخدمة المزامنة", "قرار إعدادات بيئة آمنة", "قرار حقن من إعدادات المنصة، لا من ملفات متتبعة"],
    ["P1", "استمرارية سجل دورات المطابقة", "تصميم مقترح (المحور 4)", "موافقة على كتابة السجلات على المسار الدائم"],
    ["P2", "تحسين مراقبة الخدمات المصغرة", "خطة مستقبلية", "اعتماد نطاق المراقبة بعد استقرار المحاور أعلاه"],
    ["P3", "معالجة تكرار التشغيل وأخطاء المنافذ", "تحسين تشغيلي", "موافقة على تعديل سكربتات التهيئة"],
  ],
  [12, 30, 26, 32]
));
body.push(P_BODY("تسلسل التنفيذ المقترح بعد الاعتمادات: يسبق قرار مصدر البيانات كل شيء لأنه يحدد ما إذا كانت بوابة القاعدة الفارغة ستحتاج فروقاً بين بيئة الاختبار والإنتاج، ثم ينفذ المحوران الثالث والثاني معاً لأنهما يشتركان في بوابة الإقلاع نفسها، ثم محور الاستمرارية، وتنتهي الخطة بتشغيل مصفوفة الاختبارات الموثقة في كل محور ورفع نتائجها للمالك قبل إعلان أي إغلاق."));

// 8. الملاحق
body.push(P_HEAD("8. الملاحق: الأدلة المرجعية للتحقق", 1));
body.push(P_BODY("يستند كل حكم في هذه الوثيقة إلى أدلة ملفية قابلة لإعادة الفحص، تلخصها القائمة التالية بأوقاتها الموحدة بتوقيت UTC ليوم 2026-12-17 ما لم يصرح بغير ذلك: سكربت التهيئة الرسمي .zscripts/dev.sh بترتيب خطواته (تثبيت الاعتماديات ثم db push ثم إقلاع الخادم ثم الخدمات المصغرة)؛ ملف .gitignore بسطري استثناء مجلد التوليد وملفات القاعدة؛ ملف package.json بسكربتات dev وbuild وdb:generate؛ ملف src/lib/db.ts باستيراد العميلين الساكن؛ سجلات الخدمات المصغرة المولدة عند 22:51 التي وثقت فشل دورة المطابقة الأولى بخطأ 500 وانهيار خدمة المزامنة لغياب السر ورسائل تعارض المنافذ؛ أزمنة ميلاد ملف القاعدة عند لحظتي التدوير (18:49:43 و22:50:38) مقابل أزمنة استعادة الملفات المتتبعة (22:50:19 بمحتوى مؤرخ 15 ديسمبر لقاعدة الدفع الوهمية)؛ غياب جدول سجل الترحيلات في القاعدة الجديدة بما يثبت الإنشاء بأمر db push؛ فحص قائمة نسخة repo.tar قرائياً بإثبات استثنائها ملفات القاعدة والمولدات؛ وثيقة التقارير الداخلية بتاريخ 2026-12-15 التي وثقت الظاهرة نفسها سابقاً؛ وملف جودة المشروع بأهداف الاسترداد المعلقة على تدريب استعادة لم ينفذ بعد؛ ودليل بيانات PostgreSQL القديم بحجم أربع وستين ميغابايت ومحتوياته غير المفحوصة."));
body.push(P_BODY("وتقر هذه الوثيقة حدود أدلتها بصراحة: لم يُفحص محتوى دليل بيانات PostgreSQL القديم لأن فحصه يستلزم تشغيل محرك قواعد بيانات سيعدل ملفاته وهو ممنوع في نطاق العمل القرائي؛ ولم يُختبَر مسار Supabase لعدم اتصاله بهذه البيئة أصلاً؛ ولم تُجر أي عمليات تدوير اختبارية فالأدلة على التدوير مرصودة من تدويرين طبيعيين اثنين؛ وكل إحصاءات قاعدة البيانات الواردة قراءة فقط بلا أي كتابة. وبهذه الحدود يكتمل الإطار الدليلي الذي تُحكم عليه الخطة، ويبقى القرار في كل بوابات الاعتماد لدى المالك وحده."));

// ═══════════════ DOCUMENT ═══════════════
const doc = new Document({
  styles: {
    default: {
      document: {
        run: { font: FONT, size: 24, color: BODY_COLOR },
        paragraph: { spacing: { line: 312 } },
      },
      heading1: {
        run: { font: FONT, size: 32, bold: true, color: HEAD_COLOR },
        paragraph: { spacing: { before: 360, after: 160, line: 312 } },
      },
      heading2: {
        run: { font: FONT, size: 28, bold: true, color: HEAD_COLOR },
        paragraph: { spacing: { before: 260, after: 140, line: 312 } },
      },
      heading3: {
        run: { font: FONT, size: 24, bold: true, color: HEAD_COLOR },
        paragraph: { spacing: { before: 200, after: 120, line: 312 } },
      },
    },
  },
  numbering: {
    config: ["tests-ax1", "tests-ax2", "tests-ax3", "tests-ax4"].map((ref) => ({
      reference: ref,
      levels: [{
        level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.START,
        style: { paragraph: { indent: { left: 640, hanging: 320 } } },
      }],
    })),
  },
  sections: [
    // Section 1: Cover — margin 0, no page number, no footer
    {
      properties: {
        page: { size: { width: 11906, height: 16838 }, margin: { top: 0, bottom: 0, left: 0, right: 0 } },
      },
      children: buildCoverR1({
        title: "خطة حماية البيانات واستقرار بيئة التشغيل",
        subtitle: "وثيقة تصميم موحدة للمراجعة والاعتماد — نبض المدينة | Job ID: 575868",
        englishLabel: "NABDH AL-MADINA",
        metaLines: [
          "المرجع: التقرير النهائي للتحقيق (2026-12-17) ومراجعة المالك (2026-12-18)",
          "الحالة: مسودة v1.0 — بانتظار الاعتماد، لا تنفيذ ضمنها",
          "التاريخ: 2026-12-18 | نطاق العمل: قراءة وتحليل وتوثيق فقط",
        ],
        footerLeft: "نبض المدينة — Nabdh Al-Madina",
        footerRight: "2026-12-18",
        palette: { bg: PAL.bg, accent: PAL.accent, titleColor: PAL.titleColor, subtitleColor: PAL.subtitleColor, metaColor: PAL.metaColor, footerColor: PAL.footerColor },
      }),
    },
    // Section 2: TOC — no footer (unnumbered)
    {
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1701, right: 1417 } },
      },
      children: [
        new Paragraph({
          bidirectional: true,
          alignment: AlignmentType.CENTER,
          spacing: { before: 480, after: 360 },
          children: [arRun("المحتويات", { size: 32, bold: true, color: HEAD_COLOR })],
        }),
        new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
        new Paragraph({
          bidirectional: true,
          alignment: AlignmentType.START,
          spacing: { before: 200 },
          children: [arRun("ملاحظة: هذا الفهرس مولد آلياً بحقول Word؛ لضمان دقة أرقام الصفحات بعد أي تعديل، انقر بزر الفأرة الأيمن على الفهرس واختر تحديث الحقل.", { size: 18, italics: true, color: "888888" })],
        }),
      ],
    },
    // Section 3: Body — Arabic numerals from 1
    {
      properties: {
        type: SectionType.NEXT_PAGE,
        page: {
          size: { width: 11906, height: 16838 },
          margin: { top: 1440, bottom: 1440, left: 1701, right: 1417 },
          pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL },
        },
      },
      headers: {
        default: new Header({
          children: [new Paragraph({
            bidirectional: true,
            alignment: AlignmentType.CENTER,
            children: [arRun("خطة حماية البيانات واستقرار بيئة التشغيل — نبض المدينة", { size: 18, color: "808080" })],
          })],
        }),
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "808080", font: FONT })],
          })],
        }),
      },
      children: body,
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  const out = "/home/z/my-project/download/خطة-حماية-البيانات-واستقرار-بيئة-التشغيل-نبض-المدينة.docx";
  fs.writeFileSync(out, buf);
  console.log("WROTE", out, buf.length, "bytes");
});
