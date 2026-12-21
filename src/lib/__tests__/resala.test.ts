import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createResalaPin,
  normalizeLibyanMobile,
  ResalaApiError,
  sendResalaTemplate,
} from '../resala/client';

describe('normalizeLibyanMobile', () => {
  it.each([
    ['0911234567', '218911234567'],
    ['0921234567', '218921234567'],
    ['0931234567', '218931234567'],
    ['0941234567', '218941234567'],
    ['218911234567', '218911234567'],
    ['091 123 4567', '218911234567'],
    ['+218911234567', '218911234567'],
    ['0951234567', null],
    ['091123456', null],
    ['', null],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeLibyanMobile(input)).toBe(expected);
  });
});

describe('Resala client', () => {
  const originalKey = process.env.RESALA_API_KEY;
  const fetchMock = vi.fn();

  beforeEach(() => {
    process.env.RESALA_API_KEY = 'rsl_test_key';
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalKey === undefined) delete process.env.RESALA_API_KEY;
    else process.env.RESALA_API_KEY = originalKey;
  });

  it('rejects an invalid PIN destination before making a network request', async () => {
    await expect(createResalaPin('0951234567')).rejects.toMatchObject({
      status: 422,
      type: 'InputValidation',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends PIN requests with canonical phone and bearer authorization', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => JSON.stringify({ pin: '123456' }) });
    await createResalaPin('0911234567', { serviceName: 'nabdh-password-reset' });

    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toContain('/pins?service_name=nabdh-password-reset');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer rsl_test_key');
    expect(JSON.parse(String(init.body))).toEqual({ phone: '218911234567' });
  });

  it('preserves invalid template rows for Resala reporting and canonicalizes valid rows', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => JSON.stringify({ succeeded: 1 }) });
    await sendResalaTemplate({
      smsTemplateId: 'template-1',
      records: [
        { phone: '0911234567', '$1': '123456' },
        { phone: 'not-a-phone', '$1': '123456' },
      ],
    });

    const [, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      records: [
        { phone: '218911234567', '$1': '123456' },
        { phone: 'not-a-phone', '$1': '123456' },
      ],
    });
  });

  it('rejects a template batch with no valid phone without a network request', async () => {
    await expect(sendResalaTemplate({
      smsTemplateId: 'template-1',
      records: [{ phone: 'invalid' }],
    })).rejects.toMatchObject({ status: 400, type: 'BadRequest' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves provider error type and status without retrying', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, text: async () => JSON.stringify({
      type: 'InsufficientCredit',
      message: 'localized provider message',
    }) });

    let caught: unknown;
    try { await createResalaPin('0911234567'); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ResalaApiError);
    expect(caught).toMatchObject({ status: 400, type: 'InsufficientCredit' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
