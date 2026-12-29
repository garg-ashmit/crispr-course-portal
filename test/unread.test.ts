import { describe, expect, it } from 'vitest';
import { html, page } from '../src/web/layout.js';
import { createUnread } from '../src/web/unread.js';

describe('the bell', () => {
  const user = { name: 'A B', roles: ['student'], csrf: 'c', moderator: false, exempt: false, waiting: 0, inbox: 'https://one.example/inbox' };
  const show = (unread?: number) => page({ title: 'T', homeUrl: 'https://one.example/', body: html``, user: { ...user, unread } });
  it('links to the inbox; a number only when there is something unread', () => {
    expect(show(3)).toContain('href="https://one.example/inbox" aria-label="Inbox, 3 unread"'); expect(show(3)).toContain('<b>3</b>'); expect(show(140)).toContain('<b>99+</b>');
    for (const n of [0, undefined]) expect(show(n)).toMatch(/aria-label="Inbox" title="Inbox"><svg.*?<\/svg><\/a>/);
    expect(page({ title: 'T', homeUrl: 'https://one.example/', body: html`` })).not.toContain('class="bell"');
  });
  it('asks with the token of the person, and again after 30 seconds', async () => {
    const calls: { url: string; init?: RequestInit }[] = []; let t = 0;
    const unread = createUnread('http://id:18080', { now: () => t, fetch: (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return Response.json({ unread: calls.length }); }) as typeof fetch });
    expect([await unread('a', 'tok-a'), await unread('a', 'tok-a'), await unread('b', 'tok-b')]).toEqual([1, 1, 2]);
    expect(calls[0]).toMatchObject({ url: 'http://id:18080/v1/inbox/unread-count', init: { headers: { authorization: 'Bearer tok-a' } } });
    t = 30_001; expect(await unread('a', 'tok-a')).toBe(3);
  });
  it('no answer, a refusal or nonsense: no number, and never a long wait', async () => {
    const as = (f: () => Promise<Response>) => createUnread('http://id', { fetch: f as typeof fetch })('a', 't');
    expect(await as(async () => { throw new Error('down'); })).toBeUndefined();
    expect(await as(async () => new Response('', { status: 401 }))).toBeUndefined();
    for (const x of [{}, { unread: '3' }, { unread: -1 }, { unread: 1.5 }]) expect(await as(async () => Response.json(x))).toBeUndefined();
    const hangs = createUnread('http://id', { timeoutMs: 50, fetch: ((_u: string, i: RequestInit) => new Promise((_ok, no) => { i.signal!.addEventListener('abort', () => no(new Error('timeout'))); })) as typeof fetch });
    const t = Date.now(); expect(await hangs('a', 't')).toBeUndefined(); expect(Date.now() - t).toBeLessThan(500);
  });
});
