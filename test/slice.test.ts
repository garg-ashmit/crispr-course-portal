import { describe, expect, it } from 'vitest';
import { sniffType, validateMeta, isTokenExempt } from '../src/content/service.js';
import { createHttpLedger } from '../src/ledger/client.js';
import { safeReturn } from '../src/web/auth.js';
import { esc, html, page } from '../src/web/layout.js';

describe('content checks', () => {
  it('detects the real type by content, not by name', () => {
    expect(sniffType(Buffer.from('%PDF-1.7\n...'))).toBe('application/pdf');
    expect(sniffType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffType(Buffer.from('MZ\x90\x00 this is an exe'))).toBeNull();
    expect(sniffType(Buffer.from('<html><script>'))).toBeNull();
  });

  it('validates upload metadata', () => {
    const ok = validateMeta({ course: 'cs301', title: 'OS end sem', semester: '5', year: '2024', type: 'pyq', exam_type: 'end_sem' });
    expect(ok).toMatchObject({ course: 'CS301', semester: 5, year: 2024, examType: 'end_sem' });
    expect(() => validateMeta({ course: 'CS301', title: 'x', semester: '5', year: '2024' })).toThrow();
    expect(() => validateMeta({ course: 'CS301', title: 'Title', semester: '13', year: '2024' })).toThrow();
    expect(() => validateMeta({ course: '<script>', title: 'Title', semester: '1', year: '2024' })).toThrow();
    expect(() => validateMeta({ course: 'CS301', title: 'Title', semester: '1', year: '2024', type: 'video' })).toThrow();
  });

  it('teachers are token-exempt, moderators are not', () => {
    expect(isTokenExempt(['teacher'], ['teacher'])).toBe(true);
    expect(isTokenExempt(['moderator'], ['teacher'])).toBe(false);
  });
});

describe('web helpers', () => {
  it('only allows local return paths after sign-in', () => {
    expect(safeReturn('/browse?q=os')).toBe('/browse?q=os');
    expect(safeReturn('//evil.example')).toBe('/');
    expect(safeReturn('/\\evil.example')).toBe('/');
    expect(safeReturn('https://evil.example')).toBe('/');
    expect(safeReturn(undefined)).toBe('/');
  });

  it('escapes everything interpolated into pages', () => {
    expect(esc('<img onerror=x>"')).toBe('&lt;img onerror=x&gt;&quot;');
    expect(html`<b>${'<i>'}</b>`.s).toBe('<b>&lt;i&gt;</b>');
    const p = page({ homeUrl: 'http://localhost:18080/', title: 'T', body: html`${'<script>'}` });
    expect(p).not.toContain('<script>');
    expect(p).toContain('http://localhost:18080/'); // Home goes to Crispr One
    expect(p).not.toContain('localhost:18300'); // and nowhere else
    expect(p).toContain('width=device-width');
  });
});

describe('ledger http client', () => {
  const mk = (handler: (url: string, init: RequestInit) => Response) => {
    const calls: { url: string; body: string }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      if (url.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 600 });
      return handler(url, init);
    }) as unknown as typeof fetch;
    const client = createHttpLedger({ url: 'http://ledger', tokenUrl: 'http://idp/token', clientId: 'content-portal', clientSecret: 's', fetch: f });
    return { client, calls };
  };
  const req = { userId: '00000000-0000-4000-8000-000000000001', reason: 'upload_approved', reference: 'u1', idempotencyKey: 'upload_approved:u1' };
  const problem = (status: number, code: string) => new Response(JSON.stringify({ code }), { status, headers: { 'content-type': 'application/problem+json' } });

  it('sends a reason, reference and idempotency key, never an amount', async () => {
    const { client, calls } = mk(() => Response.json({ txn_id: 't', amount: 5, balance_after: 5, replayed: false }, { status: 201 }));
    expect(await client.earn(req)).toEqual({ kind: 'paid', amount: 5, txnId: 't', replayed: false });
    const body = JSON.parse(calls.find((c) => c.url === 'http://ledger/v1/earn')!.body);
    expect(body).toMatchObject({ user_id: req.userId, reason: 'upload_approved', reference: 'u1', idempotency_key: 'upload_approved:u1' });
    expect(body.amount).toBeUndefined();
    expect(calls[0]!.body).toContain('scope=ledger%3Aearn');
  });

  it('treats 409 exempt_role as terminal and 5xx / daily cap as retry', async () => {
    expect((await mk(() => problem(409, 'exempt_role')).client.earn(req)).kind).toBe('exempt');
    expect((await mk(() => problem(503, 'down')).client.earn(req)).kind).toBe('retry');
    expect((await mk(() => problem(409, 'daily_cap_reached')).client.earn(req)).kind).toBe('retry');
    expect(await mk(() => problem(403, 'forbidden_reason')).client.earn(req)).toEqual({ kind: 'refused', code: 'forbidden_reason', status: 403 });
  });
});
