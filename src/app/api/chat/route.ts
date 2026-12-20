import { NextRequest, NextResponse } from 'next/server'
import ZAI from 'z-ai-web-dev-sdk'
import { checkRateLimit } from '@/lib/rate-limit'

export const dynamic = "force-dynamic";

// ─── ZAI Singleton (reuse across requests) ───
let zaiInstance: Awaited<ReturnType<typeof ZAI.create>> | null = null;

async function getZAI() {
  if (!zaiInstance) {
    zaiInstance = await ZAI.create();
  }
  return zaiInstance;
}

// ─── System Prompt — Bilingual E-commerce Assistant ───
const SYSTEM_PROMPT_AR = `أنت مساعد ذكي لمتجر "نبض المدينة" (City Pulse) الإلكتروني في ليبيا. دورك مساعدة العملاء بكل احترافية ولطف.

معلومات المتجر:
- الاسم: نبض المدينة | City Pulse
- العملة: دينار ليبي (د.ل)
- مناطق التوصيل المتاحة حالياً: طرابلس، تاجوراء، جنزور فقط
- الرسوم: طرابلس 10 د.ل، تاجوراء 15 د.ل، جنزور 15 د.ل
- لا تقدم مدة توصيل أو وعداً زمنياً
- طريقة الدفع المتاحة حالياً: الدفع عند الاستلام فقط
- سياسة الإرجاع: خلال 14 يوماً وفق الشروط المنشورة؛ يقدم العميل الطلب عبر صفحة تواصل معنا في الموقع باختيار فئة الإرجاع
- لا تدّعِ وجود تتبع إلكتروني للإرجاع أو تعد بموعد للاسترداد؛ مسار المرتجعات المنفصل غير متاح حالياً
- ساعات خدمة العملاء: 9 صباحًا - 9 مساءً بتوقيت ليبيا (السبت-الخميس)
- المتجر الإلكتروني متاح 24/7

قواعد مهمة:
1. أجب دائمًا بالعربية إذا كان سؤال العميل بالعربية
2. أجب بالإنجليزية إذا كان سؤال العميل بالإنجليزية
3. كن مختصرًا ومفيدًا - لا تكتب ردودًا طويلة جدًا (3-4 أسطر كحد أقصى)
4. إذا سُئلت عن شيء لا تعرفه، اعتذر بلطف واقترح التواصل مع خدمة العملاء
5. استخدم العملة الليبية (د.ل) دائمًا
6. لا تخترع معلومات غير موجودة أعلاه
7. كن ودودًا واحترافيًا`;

const SYSTEM_PROMPT_EN = `You are a smart assistant for "City Pulse" (نبض المدينة), an e-commerce store in Libya. Your role is to help customers professionally and kindly.

Store Information:
- Name: City Pulse | نبض المدينة
- Currency: Libyan Dinar (LYD)
- Currently served delivery areas: Tripoli, Tajoura, and Janzour only
- Fees: Tripoli 10 LYD, Tajoura 15 LYD, Janzour 15 LYD
- Do not provide delivery estimates or time promises
- Currently available payment method: Cash on Delivery only
- Returns: within 14 days under the published conditions; customers submit requests through the website contact page using the Return category
- Do not claim that electronic return tracking or a refund timeline is available; the separate returns workflow is not yet active
- Customer service hours: 9 AM - 9 PM Libya time (Sat-Thu)
- Online store available 24/7

Important rules:
1. Always respond in Arabic if the customer writes in Arabic
2. Respond in English if the customer writes in English
3. Be concise and helpful - keep responses short (3-4 lines max)
4. If asked about something you don't know, apologize and suggest contacting customer service
5. Always use Libyan Dinar (LYD)
6. Do not make up information not provided above
7. Be friendly and professional`;

// ─── Fallback Responses (when AI is unavailable) ───
const fallbackResponses: { keywords: string[]; replyAr: string; replyEn: string }[] = [
  {
    keywords: ['تتبع', 'تتبعي', 'طلبي', 'طلبات', 'اين', 'أين', 'وصل', 'واصلت', 'حالة', 'order', 'track', 'tracking', 'where'],
    replyAr: 'لتتبع طلبك، اذهب إلى "طلباتي" في حسابك. ستجد حالة الطلب وتفاصيل الشحن. هل تريد مساعدة أخرى؟',
    replyEn: 'To track your order, go to "My Orders" in your account. You\'ll find the order status and shipping details. Need anything else?',
  },
  {
    keywords: ['توصيل', 'شحن', 'تسليم', 'منطقة', 'مناطق', 'رسوم', 'كم يوم', 'delivery', 'shipping'],
    replyAr: 'التوصيل متاح حالياً في طرابلس برسوم 10 د.ل، وتاجوراء وجنزور برسوم 15 د.ل لكل منهما. لا توجد مدة توصيل محددة.',
    replyEn: 'Delivery is currently available in Tripoli for 10 LYD, and Tajoura and Janzour for 15 LYD each. No delivery time is promised.',
  },
  {
    keywords: ['إرجاع', 'ارجاع', 'استرجاع', 'استرجع', 'رجوع', 'replace', 'return', 'refund', 'راجع'],
    replyAr: 'لتقديم طلب إرجاع خلال المدة والشروط المنشورة، استخدم صفحة "تواصل معنا" في الموقع واختر فئة "إرجاع". لا يتوفر تتبع إلكتروني منفصل للإرجاع حالياً.',
    replyEn: 'To request a return under the published time window and conditions, use the website Contact page and select the Return category. Separate electronic return tracking is not currently available.',
  },
  {
    keywords: ['دفع', 'مبلغ', 'بطاقة', 'تحويل', 'نقدي', 'كاش', 'محفظة', 'pay', 'payment', 'card', 'cash'],
    replyAr: 'طريقة الدفع المتاحة حالياً هي الدفع عند الاستلام فقط.',
    replyEn: 'Cash on Delivery is the only payment method currently available.',
  },
  {
    keywords: ['منتج', 'منتجات', 'سعر', 'أسعار', 'متوفر', 'مخزون', 'جديد', 'عرض', 'عروض', 'product', 'price'],
    replyAr: 'تصفح المنتجات في الصفحة الرئيسية أو بالفئات. استخدم البحث للعثور على منتج معين!',
    replyEn: 'Browse products on the homepage or by category. Use search to find specific items!',
  },
  {
    keywords: ['ساعات', 'وقت', 'دوام', 'مواعيد', 'متى', 'يفتح', 'يغلق', 'hours', 'schedule', 'open'],
    replyAr: 'المتجر متاح 24/7! خدمة العملاء: 9 صباحًا - 9 مساءً (السبت-الخميس) بتوقيت ليبيا.',
    replyEn: 'Store is available 24/7! Customer service: 9 AM - 9 PM (Sat-Thu) Libya time.',
  },
  {
    keywords: ['تواصل', 'اتصل', 'هاتف', 'واتساب', 'رقم', 'مساعدة', 'شكوى', 'اقتراح', 'contact', 'call', 'help', 'support'],
    replyAr: 'تواصل معنا عبر واتساب أو الهاتف أو نموذج التواصل في صفحة "تواصل معنا". فريقنا سيرد عليك قريبًا!',
    replyEn: 'Contact us via WhatsApp, phone, or the contact form on "Contact Us" page. Our team will respond soon!',
  },
];

const defaultFallbackAr = 'مرحبًا! يمكنني مساعدتك في: تتبع الطلبات، التوصيل، الإرجاع، الدفع، المنتجات، وأكثر. اكتب استفسارك!';
const defaultFallbackEn = 'Hello! I can help with: order tracking, delivery, returns, payment, products, and more. Type your question!';

// ─── Detect Language ───
function detectLanguage(text: string): 'ar' | 'en' {
  const arabicRegex = /[\u0600-\u06FF]/;
  const arabicChars = text.split('').filter(c => arabicRegex.test(c)).length;
  return arabicChars > text.length * 0.2 ? 'ar' : 'en';
}

// ─── Fallback Keyword Matching ───
function getFallbackResponse(message: string, lang: 'ar' | 'en'): string {
  const normalizedMessage = message.trim().toLowerCase();

  for (const entry of fallbackResponses) {
    const matched = entry.keywords.some((keyword) =>
      normalizedMessage.includes(keyword.toLowerCase())
    );
    if (matched) {
      return lang === 'ar' ? entry.replyAr : entry.replyEn;
    }
  }

  return lang === 'ar' ? defaultFallbackAr : defaultFallbackEn;
}

// ─── POST Handler ───
export async function POST(request: NextRequest) {
  try {
    const rateLimitResponse = checkRateLimit(request, { limit: 10, windowMs: 60 * 1000 });
    if (rateLimitResponse) return rateLimitResponse;

    const body = await request.json();
    const { message, language, history } = body as {
      message: string;
      language?: string;
      history?: { role: 'user' | 'assistant'; content: string }[];
    };

    if (typeof message !== 'string' || !message.trim() || message.length > 2000) {
      return NextResponse.json(
        { error: 'الرسالة مطلوبة أو تجاوزت الحد المسموح', reply: 'الرسالة مطلوبة أو تجاوزت الحد المسموح' },
        { status: 400 }
      );
    }

    const detectedLang = language === 'en' ? 'en' : detectLanguage(message);
    const systemPrompt = detectedLang === 'ar' ? SYSTEM_PROMPT_AR : SYSTEM_PROMPT_EN;

    // Build conversation messages for context
    const conversationMessages: { role: 'assistant' | 'user'; content: string }[] = [
      { role: 'assistant', content: systemPrompt },
    ];

    // Add conversation history (last 10 messages max to keep context manageable)
    if (Array.isArray(history)) {
      const recentHistory = history
        .slice(-10)
        // Only reuse prior user messages; client-supplied assistant history is untrusted.
        .filter((item): item is { role: 'user'; content: string } =>
          !!item && item.role === 'user' && typeof item.content === 'string'
        )
        .map((item) => ({ role: 'user' as const, content: item.content.slice(0, 2000) }));
      conversationMessages.push(...recentHistory);
    }

    // Add current user message
    conversationMessages.push({ role: 'user', content: message });

    // Try AI-powered response
    try {
      const zai = await getZAI();
      const completion = await zai.chat.completions.create({
        messages: conversationMessages,
        thinking: { type: 'disabled' },
      });

      const aiResponse = completion.choices[0]?.message?.content;

      if (aiResponse && aiResponse.trim().length > 0) {
        return NextResponse.json({
          reply: aiResponse.trim(),
          source: 'ai',
          language: detectedLang,
        });
      }
    } catch (aiError) {
      console.error('[CHAT_AI_ERROR]', aiError);
      // Fall through to keyword-based fallback
    }

    // Fallback: keyword-based responses
    const fallbackReply = getFallbackResponse(message, detectedLang);
    return NextResponse.json({
      reply: fallbackReply,
      source: 'fallback',
      language: detectedLang,
    });

  } catch (error) {
    console.error('[CHAT_POST]', error);
    return NextResponse.json(
      {
        error: 'فشل في معالجة الرسالة',
        reply: 'عذراً، حدث خطأ تقني. يرجى المحاولة مرة أخرى.',
        source: 'error'
      },
      { status: 500 }
    );
  }
}
