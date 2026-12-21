/**
 * Server-only Resala API client.
 * Never import from a Client Component or expose ResalaPinResponse.pin to the browser.
 */

const RESALA_API_BASE_URL = 'https://dev.resala.ly/api/v1';

type ResalaErrorType =
  | 'AccountExpired' | 'InsufficientCredit' | 'BadRequest' | 'Unauthorized'
  | 'TokenExpired' | 'Forbidden' | 'NotFound' | 'InputValidation' | (string & {});

export interface ResalaErrorPayload {
  type?: ResalaErrorType;
  message?: string;
  errors?: Record<string, string[] | string>;
  [key: string]: unknown;
}

export class ResalaApiError extends Error {
  readonly status: number;
  readonly type: ResalaErrorType | 'UnknownError';
  readonly errors?: Record<string, string[] | string>;
  readonly payload: ResalaErrorPayload;

  constructor(status: number, payload: ResalaErrorPayload) {
    // Callers branch on type, never on localized message text.
    super(payload.message || 'Resala request failed (HTTP ' + status + ')');
    this.name = 'ResalaApiError';
    this.status = status;
    this.type = payload.type || 'UnknownError';
    this.errors = payload.errors;
    this.payload = payload;
  }
}

export interface ResalaPinResponse {
  id: string;
  /** Sensitive verification value; keep server-side only. */
  pin: string;
  code: string;
  region: string;
  number: string;
  content: string;
  hit_count: number;
  created_at: string;
  updated_at: string;
  sender_name: string;
}

export interface CreatePinOptions {
  serviceName?: string;
  test?: boolean;
  length?: number;
  autofill?: boolean;
  sender?: string;
}

export interface ResalaTemplateRecord {
  phone: string;
  scheduled_at?: string;
  [placeholder: string]: string | undefined;
}

export interface SendTemplateOptions {
  smsTemplateId: string;
  records: ResalaTemplateRecord[];
  test?: boolean;
  sender?: string;
  scheduledAt?: string;
}

export interface ResalaTemplateResponse {
  is_prod: boolean;
  total_messages: number;
  total_free_messages: number;
  total_sent_free_messages: number;
  total_cost: number;
  succeeded: number;
  failed: number;
  failed_numbers: string[];
  invalid_numbers: Array<string | { phone?: string; [key: string]: unknown }>;
  sender_names: {
    libyana?: string;
    almadar?: string;
    international?: string;
    [network: string]: string | undefined;
  };
  sms_template_version: {
    id: string;
    version_number: number;
    body: string;
    status: string;
  };
}

export interface SentViewItem {
  id: string;
  code: string;
  region: string;
  number: string;
  content: string;
  source: string;
  status: string;
  pages: number;
  env: string;
  created_at: string;
  updated_at: string;
}

export interface SentViewResponse {
  data: SentViewItem[];
  meta: { total: number; per_page: number; current_page: number; last_page: number };
}

export interface SentViewOptions {
  filters?: string;
  q?: string;
  sorts?: string;
  page?: number;
  paginate?: boolean | number;
}

function getApiKey(): string {
  const apiKey = process.env.RESALA_API_KEY;
  if (!apiKey || !apiKey.startsWith('rsl_')) {
    throw new Error('RESALA_API_KEY is missing or invalid');
  }
  return apiKey;
}

/**
 * Accepts local 091/092/093/094 numbers or international 21891/21892/21893/21894.
 * Returns canonical international digits, e.g. 218910001234.
 */
export function normalizeLibyanMobile(phone: string): string | null {
  const compact = phone.replace(/[\s()-]/g, '');
  const international = compact.startsWith('+') ? compact.slice(1) : compact;
  if (/^09[1-4]\d{7}$/.test(international)) return '218' + international.slice(1);
  if (/^2189[1-4]\d{7}$/.test(international)) return international;
  return null;
}

function addOptionalQuery(
  url: URL,
  values: Record<string, string | number | boolean | undefined>
): void {
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
}

async function resalaRequest<T>(
  path: string,
  options: {
    method: 'GET' | 'POST';
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
  }
): Promise<T> {
  const url = new URL(RESALA_API_BASE_URL + path);
  addOptionalQuery(url, options.query || {});

  // No retry: a failed/timed-out send may already have been delivered.
  const response = await fetch(url, {
    method: options.method,
    headers: {
      Authorization: 'Bearer ' + getApiKey(),
      Accept: 'application/json',
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    cache: 'no-store',
  });

  const responseText = await response.text();
  let payload: unknown;
  try {
    payload = responseText ? JSON.parse(responseText) : {};
  } catch {
    payload = { message: 'Resala returned a non-JSON response' };
  }

  if (!response.ok) {
    const errorPayload = payload && typeof payload === 'object'
      ? payload as ResalaErrorPayload
      : { message: 'Unknown Resala error' };
    throw new ResalaApiError(response.status, errorPayload);
  }

  return payload as T;
}

/** Creates and sends a Resala PIN SMS. Server-side only. */
export async function createResalaPin(
  phone: string,
  options: CreatePinOptions = {}
): Promise<ResalaPinResponse> {
  const normalizedPhone = normalizeLibyanMobile(phone);
  if (!normalizedPhone) {
    throw new ResalaApiError(422, {
      type: 'InputValidation',
      errors: { phone: ['Phone must be a valid Libyan mobile (091/092/093/094)'] },
    });
  }

  return resalaRequest<ResalaPinResponse>('/pins', {
    method: 'POST',
    query: {
      service_name: options.serviceName,
      test: options.test,
      len: options.length,
      autofill: options.autofill,
      sender: options.sender,
    },
    body: { phone: normalizedPhone },
  });
}

/**
 * Sends template records to Resala. Valid numbers are canonicalized; invalid rows
 * are intentionally retained so Resala can skip them and report invalid_numbers.
 */
export async function sendResalaTemplate(
  options: SendTemplateOptions
): Promise<ResalaTemplateResponse> {
  if (!options.smsTemplateId.trim()) throw new TypeError('smsTemplateId is required');
  if (options.records.length === 0) throw new TypeError('At least one template record is required');

  const records = options.records.map((record) => {
    const phone = normalizeLibyanMobile(record.phone);
    return phone ? { ...record, phone } : { ...record };
  });

  if (!records.some((record) => normalizeLibyanMobile(record.phone) !== null)) {
    throw new ResalaApiError(400, {
      type: 'BadRequest',
      message: 'A template request must contain at least one valid Libyan mobile number',
    });
  }

  return resalaRequest<ResalaTemplateResponse>('/messages/send-template', {
    method: 'POST',
    query: {
      sms_template_id: options.smsTemplateId,
      test: options.test,
      sender: options.sender,
      scheduled_at: options.scheduledAt,
    },
    body: { records },
  });
}

/** Reads the authenticated account's sent-message history. */
export async function getResalaSentView(
  options: SentViewOptions = {}
): Promise<SentViewResponse> {
  return resalaRequest<SentViewResponse>('/sent-view', {
    method: 'GET',
    query: {
      filters: options.filters,
      q: options.q,
      sorts: options.sorts,
      page: options.page,
      paginate: options.paginate,
    },
  });
}
