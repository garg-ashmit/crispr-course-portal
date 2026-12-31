import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { academicYear, getCourse, normalizeCode } from '../catalogue/service.js';
import type { Config } from '../config.js';
import {
  MATERIAL_TYPES, UPLOAD_EXAMS, UUID_RE, approve, assertModerator, editFooter, fileName, getUpload, paperAt, publishKey, publishType, reject, waitingCourses, type UploadRow,
} from '../content/service.js';
import { findStarts } from '../content/guess.js';
import { PAGES_PER_MINUTE, cutsOf, editDetails, editMaterial, orderQueue, pagesToSee, readingNow, readingQueue, recut, undo, undoable, waitingIn, warnings, points, progressOf, pushBack, readingWork, stopReading } from '../content/review.js';
import { originalGone } from '../people/erase.js';
import { HttpProblem } from '../problem.js';
import type { ObjectStore } from '../storage/object-store.js';
import type { Session } from './auth.js';
import { FOLDERS, decideLink, modulesOf, waitingLinks } from '../content/material.js';
import { materialFacts, paperFacts } from './drafts.js';
import { asset, EXAM_LABEL, TYPE_LABEL, fmtBytes, fmtDate, html, raw, type Raw } from './layout.js';

const MAX_COMPARE = 4;
const TABS: [string, string, (u: Pick<UploadRow, 'type' | 'exam_type'>) => boolean][] = [
  ['sessional', 'Sessional', (u) => u.type === 'pyq' && !!u.exam_type?.startsWith('sessional')],
  ['mid', 'Mid sem', (u) => u.type === 'pyq' && u.exam_type === 'mid_sem'],
  ['end', 'End sem', (u) => u.type === 'pyq' && !!u.exam_type?.startsWith('end_sem')],
  ['other', 'Other exams', (u) => u.type === 'pyq' && (!u.exam_type || u.exam_type === 'other')],
  ['material', 'Course material', (u) => u.type !== 'pyq'],
];
const numbers = (v: unknown) => String(v ?? '').split(',').filter(Boolean).map(Number);

export interface ModerationDeps {
  config: Config;
  pool: Pool;
  store: ObjectStore;
  send(reply: FastifyReply, req: FastifyRequest, title: string, active: string, body: Raw, extra?: { wide?: boolean }): Promise<FastifyReply>;
  guard(fn: (req: FastifyRequest, reply: FastifyReply, s: Session) => Promise<unknown>): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  csrfOk(req: FastifyRequest, s: Session, token: unknown): void;
  streamFile(reply: FastifyReply, bucket: string, key: string, u: UploadRow, disposition: 'attachment' | 'inline'): Promise<FastifyReply>;
}

/** Subjects -> page previews -> one file, or up to four side by side. Moderators and admins with a second factor only. */
export function moderationRoutes(app: FastifyInstance, d: ModerationDeps): void {
  const { config, pool, store } = d;
  const staff = (fn: (req: FastifyRequest, reply: FastifyReply, s: Session) => Promise<unknown>) => d.guard((req, reply, s) => { assertModerator(s, config); return fn(req, reply, s); });
  /** a submitted upload; drafts belong to their uploader alone */
  const submitted = async (req: FastifyRequest): Promise<UploadRow> => {
    const u = await getUpload(pool, (req.params as { id: string }).id);
    if (!u?.submitted_at) throw new HttpProblem(404, 'not_found', 'Not found', 'This upload does not exist any more.');
    return u;
  };
  const kind = (u: UploadRow) => (u.type === 'pyq' ? EXAM_LABEL[u.exam_type ?? 'other'] ?? 'Exam' : TYPE_LABEL[u.type] ?? u.type);

  /** what happened when this paper was cut out of a bigger file */
  const bundleNote = (u: UploadRow) => {
    const b = u.checks.bundle as { part?: number; of?: number; name?: string; photos?: number; reordered?: boolean; by_moderator?: boolean } | undefined;
    if (!b) return '';
    const say = [
      b.part ? html`Part ${b.part} of ${b.of} from ${b.photos ? `${b.photos} photos` : b.name}, page ${u.bundle_pages!.join(', ')}. <a href="/moderate/${u.id}/file?original=1" target="_blank" rel="noopener">Open the whole file</a>.` : b.photos ? html`Made from ${b.photos} photos.` : '',
      b.reordered ? html`The student changed the order of the pages.` : '', b.by_moderator ? html`Cut by a moderator.` : '',
    ].filter(Boolean);
    return html`<div class="notice info">${say.map((x, i) => html`${i ? ' ' : ''}${x}`)}</div>`;
  };

  app.get('/moderate', staff(async (req, reply, s) => {
    const [list, queue, back, links] = await Promise.all([waitingCourses(pool, s.sub), readingQueue(pool, s.sub), undoable(pool, s.sub), waitingLinks(pool, s.sub)]);
    const total = list.reduce((a, c) => a + c.waiting, 0);
    return d.send(reply, req, 'Manage requests', 'moderate', html`
      <div class="hero"><h1>Manage requests</h1><p class="lead">${total ? `${total} file${total === 1 ? '' : 's'} waiting for a decision. The busiest subjects come first.` : queue.length ? 'Nothing to decide right now. The computer is still reading new files, see the queue below.' : links.length ? 'No files are waiting, only links.' : 'Everything is decided. Nothing is waiting.'}</p></div>
      ${list.length ? html`<div class="courses">${list.map((c) => html`<a class="course" href="/moderate/c/${c.code}"><b>${c.code}<span class="badge">${c.waiting}</span></b><span>${c.title || 'Not in the official course list'}</span>
        <small>${c.papers ? `${c.papers} PYQ${c.papers === 1 ? '' : 's'}` : ''}${c.papers && c.waiting > c.papers ? ', ' : ''}${c.waiting > c.papers ? `${c.waiting - c.papers} material` : ''} · oldest ${fmtDate(c.oldest)}</small></a>`)}</div>` : ''}
      ${links.length ? html`<section class="fold"><b>Suggested links (${links.length})</b><ul class="queue">${links.map((l) => html`<li data-link="${l.id}"><b>${l.title}</b><span>${l.course}${l.module ? `, module ${l.module}` : ''}</span><span>${l.who}</span>
          <a href="${l.url}" target="_blank" rel="noopener noreferrer">${new URL(l.url).hostname}</a><label class="check"><input type="checkbox"> I opened it. It is free to use and fits.</label>
          <button type="button" class="btn sm" data-yes disabled>Publish</button><button type="button" class="btn ghost sm" data-no>Reject</button></li>`)}</ul></section>` : ''}
      ${back.length ? html`<details class="fold"><summary>Marked yellow or red in the last day (${back.length})</summary>
        <ul class="queue">${back.map((u) => html`<li data-id="${u.id}"><b>${u.title}</b><span>${u.uploader_student_id ?? u.uploader_name ?? ''}</span><span>${u.effort ? '★ Good effort' : '✕ Rejected'}: ${u.rejection_reason}</span><button type="button" class="btn ghost sm" data-undo>Undo</button></li>`)}</ul></details>` : ''}
      <p class="muted" style="margin:0">Your own uploads are decided by another moderator and do not appear here.</p>
      ${await tools(s, '')}`, {});
  }));

  /**
   * What the computer reads (OCR) now and next, at the bottom of every review page: number of pages and the time until it is ready. Pointing at a file opens it with
   * its menu; dragging changes the order; one big file can be thrown out before it holds up all the others.
   */
  const strip = async (s: Session): Promise<Raw> => {
    const list = await readingQueue(pool, s.sub), [busy, far] = await Promise.all([readingNow(pool, list.map((x) => x.id)), progressOf(pool)]);
    const work = (x: { id: string; pages: number }) => readingWork(x.pages) * (1 - (busy.has(x.id) ? far.get(x.id) ?? 0 : 0) / 100), first = list.find((x) => busy.has(x.id)), total = list.reduce((a, x) => a + work(x), 0);
    const rows = [...list.filter((x) => busy.has(x.id)), ...list.filter((x) => !busy.has(x.id))], pages = rows.reduce((a, x) => a + x.pages, 0);
    let before = 0;
    const min = (n: number) => `${n} min`;
    return html`<div class="ocr-head"><button type="button" class="ocr-fold" aria-expanded="true" aria-controls="ocr-list"><b>OCR queue</b><span>${rows.length ? `${rows.length} file${rows.length === 1 ? '' : 's'}, ${pages} page${pages === 1 ? '' : 's'}, about ${min(Math.max(1, Math.ceil(total / PAGES_PER_MINUTE)))}${first ? `. Reading now: ${far.get(first.id) ?? 0} %` : ''}` : 'empty, every file has been read'}</span></button></div>
      ${rows.length ? html`<ol id="ocr-list" class="ocr-list">${rows.map((x, i) => {
        before += work(x); const own = Math.max(1, Math.ceil(readingWork(x.pages) / PAGES_PER_MINUTE)), pc = far.get(x.id) ?? 0, now = busy.has(x.id), big = x.pages >= 60;
        return html`<li class="ocr-doc ${now ? 'now' : ''} ${big ? 'big' : ''}" data-id="${x.id}" draggable="true" tabindex="0" aria-label="${i + 1}. ${x.title}, ${x.pages} pages${now ? ', being read' : ''}">
          <span class="ocr-pic">${x.thumb ? html`<img src="/moderate/${x.id}/thumb" alt="" loading="lazy" decoding="async" draggable="false">` : html`<i>PDF</i>`}</span>
          <span class="ocr-t"><b>${x.title}</b><span>${x.pages} page${x.pages === 1 ? '' : 's'}${big ? ', large' : ''}</span><span>${now ? `Reading now, ${pc} %` : `Ready in ${min(Math.max(1, Math.ceil(before / PAGES_PER_MINUTE)))}`}</span></span>
          ${now ? html`<progress class="ocr-bar" max="100" value="${pc}" aria-label="Read so far">${pc} %</progress>` : ''}<span class="ocr-more"><span>${x.course}, sent by ${x.who}. Takes ${min(own)}.</span>${now ? html`<span class="ocr-acts"><button type="button" data-move="later" aria-label="One place later">▶ Later</button><button type="button" data-move="back">To the end</button><button type="button" class="away" data-move="out">Throw out</button></span>` : html`<span class="ocr-acts"><button type="button" data-move="first" ${i === (busy.size ? busy.size : 0) ? raw('disabled') : ''}>Read next</button><button type="button" data-move="left" aria-label="One place earlier">◀</button><button type="button" data-move="right" aria-label="One place later">▶</button><button type="button" data-move="back">To the end</button><button type="button" class="away" data-move="out">Throw out</button></span>`}</span></li>`; })}</ol>` : ''}`;
  };
  app.get('/moderate/strip', staff(async (_req, reply, s) => reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send((await strip(s)).s)));

  /** the reason box and the scripts every moderation page shares */
  const tools = async (s: Session, code: string) => html`<aside class="ocr" aria-label="OCR queue">${await strip(s)}</aside><link rel="stylesheet" href="${asset('moderate.css')}"><script src="${asset('moderate.js')}" type="module"></script>
    <div id="mod" data-csrf="${s.csrf}" data-until="<!--portal:until-->" data-code="${code}" hidden></div>
    <dialog class="ask" aria-labelledby="ask-t"><form method="dialog"><h2 id="ask-t"></h2><p></p>
      <div class="why" hidden><div class="tabs">${['Too blurry to read', 'Pages are missing', 'Already in the library', 'Not study material'].map((t) => html`<button type="button" class="chip">${t}</button>`)}</div>
        <label>Reason (the uploader sees it)<textarea rows="3" maxlength="500"></textarea></label></div>
      <div class="acts"><button class="btn ghost" value="no">Cancel</button><button class="btn" value="yes"></button></div></form></dialog>`;

  app.get('/moderate/c/:code', staff(async (req, reply, s) => {
    const code = normalizeCode((req.params as { code: string }).code);
    const [course, all] = await Promise.all([getCourse(pool, code), waitingIn(pool, code, s.sub)]);
    if (!all.length) return reply.redirect('/moderate');
    const tabs = TABS.map(([key, label, fits]) => ({ key, label, rows: all.filter(fits) })).filter((t) => t.rows.length || !['other', 'material'].includes(t.key));
    const want = (req.query as { tab?: string }).tab;
    const tab = tabs.find((t) => t.key === want) ?? tabs.find((t) => t.rows.length)!;
    const groups = new Map<string, UploadRow[]>();
    for (const u of tab.rows) { const k = u.type === 'pyq' ? `${9999 - u.year}|${u.exam_type}` : String(FOLDERS.findIndex((f) => f.type === u.type)); groups.set(k, [...(groups.get(k) ?? []), u]); }
    const list = await Promise.all([...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(async ([, rows]) => ({ rows, best: rows[0]!.type === 'pyq' ? await paperAt(pool, code, rows[0]!.year, rows[0]!.exam_type ?? '') : undefined })));
    const sheet = (u: UploadRow, src: string) => html`<span class="sheet">${u.thumbnail_key ? html`<img src="${src}" alt="" loading="lazy" decoding="async">` : html`<b>${fileName(u).split('.').pop()!.toUpperCase()}</b>`}</span>`;
    const card = (u: UploadRow) => { const w = warnings(u).length; return html`<div class="file pickable"><label class="tickbox"><input type="checkbox" name="id" value="${u.id}" data-pyq="${u.type === 'pyq' ? '1' : ''}" aria-label="Select ${u.title}"></label>
          <a class="file" href="/moderate/view?id=${u.id}" data-open="${u.id}">${sheet(u, `/moderate/${u.id}/thumb`)}
          <span class="cap"><b>${u.type === 'pyq' ? u.uploader_student_id ?? u.uploader_name ?? 'unknown' : `${u.module ? `Module ${u.module}` : u.module === 0 ? 'Whole course' : 'Module not sure'} · ${academicYear(u.year)}`}</b>${u.type === 'pyq' ? '' : html`<span>${u.title}</span>`}
            <small>${u.type === 'pyq' ? '' : `${u.uploader_student_id ?? u.uploader_name ?? 'unknown'} · `}${fmtDate(u.submitted_at)}${u.pages ? ` · ${u.pages} p.` : ''}${u.readability !== null ? ` · readable ${u.readability}%` : ''}</small>
            ${w ? html`<small class="hint">${w} warning${w === 1 ? '' : 's'}</small>` : ''}</span></a></div>`; };
    return d.send(reply, req, `${code} · Requests`, 'moderate', html`
      <form method="get" action="/moderate/view" id="pick" data-max="${MAX_COMPARE}" style="display:contents">
        <div class="folderhead"><div><a class="muted" href="/moderate">Manage requests</a><h1>${code} <span>${course?.title ?? ''}</span></h1></div>
          <p class="muted" style="margin:0">Tick files to decide several at once.</p></div>
        <div class="pickbar" hidden role="toolbar" aria-label="Selected files"><b></b><button class="btn sm" type="button" data-many="approve">✓ Publish…</button><button class="btn yellow sm" type="button" data-many="effort">★ Good effort, 1 token</button><button class="btn red sm" type="button" data-many="reject">✕ Reject, 0 tokens</button><button class="btn ghost sm" type="submit" id="compare">Compare</button><button class="btn ghost sm" type="button" data-many="none">Clear</button><span role="status"></span></div>
        <nav class="tabs" aria-label="Kind of upload">${tabs.map((t) => html`<a href="/moderate/c/${code}?tab=${t.key}" class="${t === tab ? 'on' : ''}" ${t === tab ? raw('aria-current="page"') : ''}>${t.label} <b>${t.rows.length}</b></a>`)}</nav>
        ${tab.rows.length ? '' : html`<p class="lead">Nothing is waiting here.</p>`}
        ${list.map(({ rows, best }) => html`<section class="slot ${best ? 'has' : ''}">
          ${rows[0]!.type === 'pyq' ? html`<h2>${kind(rows[0]!)} ${academicYear(rows[0]!.year)} ${best ? html`<span class="pill">✓ Published</span>` : html`<span class="pill warn">${rows.length > 1 ? `Pick the best of ${rows.length}` : 'Not published yet'}</span>`}</h2>` : html`<h2>${FOLDERS.find((f) => f.type === rows[0]!.type)?.title ?? 'Other'}</h2>`}
          <div class="files">${best ? html`<div class="file best"><a class="file" href="/items/${best.id}" target="_blank" rel="noopener">${sheet(best, `/items/${best.id}/thumb`)}<span class="cap"><b>✓ In the library</b><small>${best.uploader_student_id ?? best.uploader_name ?? ''}${best.readability !== null ? ` · readable ${best.readability}%` : ''}</small></span></a></div>` : ''}
            ${rows.map(card)}</div></section>`)}
      </form>${await tools(s, code)}`, {});
  }));

  /** One file with everything a moderator needs. Used by the pop-up and by the page that compares up to four. */
  async function panel(u: UploadRow, s: Session): Promise<Raw> {
    const own = u.user_id === s.sub;
    const scanned = u.checks.clamav === 'ok' || config.prepMode === 'inline';
    const pdf = !!u.cleaned_key && publishType(u) === 'application/pdf';
    const pyq = u.type === 'pyq';
    const twin = u.duplicate_of ? await getUpload(pool, u.duplicate_of) : undefined;
    const best = pyq ? await paperAt(pool, u.course, u.year, u.exam_type ?? '') : undefined;
    const fact = (k: string, v: unknown) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`;
    const off = own ? raw('disabled') : '';
    const mods = pyq ? [] : await modulesOf(pool, u.course);
    const years = Array.from({ length: new Date().getUTCFullYear() - 2010 + 1 }, (_, i) => new Date().getUTCFullYear() - i);
    return html`<article class="panel" data-id="${u.id}" data-pages="${pdf ? u.pages ?? 1 : 0}" data-need="${pagesToSee(u).join(',')}" data-green="${best ? '1' : ''}" data-pyq="${pyq ? '1' : ''}" data-title="${u.title}" data-name="${u.footer_author ?? ''}" data-quote="${u.footer_quote ?? ''}">
      <div class="view" tabindex="0" aria-label="Pages of ${u.title}">${pdf ? '' : html`<div class="nopre"><b>${fileName(u).split('.').pop()!.toUpperCase()}</b><p>This type of file has no preview.</p><a class="btn ghost sm" href="/moderate/${u.id}/file">Download it</a></div>`}</div>
      <div class="facts"><h2>${u.title}</h2>
        ${best ? html`<div class="notice ok">✓ <a href="/items/${best.id}" target="_blank" rel="noopener">This paper is published already</a>.${u.replaces ? ' The student says this copy is clearer.' : ''}${best.readability !== null && u.readability !== null ? ` Readability: published ${best.readability}, this one ${u.readability}.` : ''}</div>` : ''}
        ${twin && twin.status === 'approved' ? html`<div class="notice err">Same file as <a href="/items/${twin.id}" target="_blank" rel="noopener">${twin.title}</a>.</div>` : ''}
        ${bundleNote(u)}
        ${own ? '' : html`<fieldset class="warns points"><legend>Check before publishing</legend>${points(u).map((w) => html`<label class="check"><input type="checkbox" data-warn="${w.key}"><span>${w.text}</span></label>`)}</fieldset><div class="warns">${warnings(u).map((w) => html`<label class="check"><input type="checkbox" data-warn="${w.key}"><span>${w.text}</span></label>`)}</div>`}
        <label>Name<input name="name" maxlength="60" value="${u.footer_author ?? ''}" ${pdf && !own ? '' : raw('disabled')}></label>
        <label>Quote<textarea name="quote" rows="2" maxlength="200" ${pdf && !own ? '' : raw('disabled')}>${u.footer_quote ?? ''}</textarea></label>
        <dl>${fact('Uploaded by', `${u.uploader_student_id ?? ''} ${u.uploader_name && u.uploader_name.toUpperCase() !== u.uploader_student_id ? `(${u.uploader_name})` : ''}${u.uploader_roles.includes('teacher') ? ', teacher' : ''}`)}
          ${fact('Sent', fmtDate(u.submitted_at))}${fact('Size', `${u.pages ? `${u.pages} page${u.pages === 1 ? '' : 's'}, ` : ''}${fmtBytes(Number(u.size_bytes ?? 0))}`)}${fact('Virus scan', u.checks.clamav === 'ok' ? 'Clean' : 'Not scanned')}${u.readability !== null ? fact('Readability', `${u.readability} of 100`) : ''}
          ${fact('Original', html`<a href="/moderate/${u.id}/file?original=1" target="_blank" rel="noopener">${u.original_name ?? 'open'}</a>`)}</dl>
        <div class="what">${pyq ? '' : html`<label class="wide">Title<input name="title" maxlength="120" value="${u.title}" ${off}></label>`}
          <label>Course<input name="course" maxlength="12" value="${u.course}" ${off}></label>
          ${pyq ? html`<label>Exam<select name="exam" ${off}>${[...new Set([...UPLOAD_EXAMS, u.exam_type ?? 'other'])].map((e) => html`<option value="${e}" ${e === u.exam_type ? raw('selected') : ''}>${EXAM_LABEL[e]}</option>`)}</select></label>`
            : html`<label>Folder<select name="type" ${off}>${MATERIAL_TYPES.map((t) => html`<option value="${t}" ${t === u.type ? raw('selected') : ''}>${TYPE_LABEL[t]}</option>`)}</select></label>
          <label>Module<select name="module" ${off}><option value="">Not sure</option><option value="0" ${u.module === 0 ? raw('selected') : ''}>Whole course</option>${mods.map((m) => html`<option value="${m.no}" ${m.no === u.module ? raw('selected') : ''}>${m.no}. ${m.title}</option>`)}</select></label>`}
          <label>Year<select name="year" ${off}>${years.map((y) => html`<option value="${y}" ${y === u.year ? raw('selected') : ''}>${academicYear(y)}</option>`)}</select></label>
          <button type="button" class="btn ghost sm" data-details hidden>Save the correction</button></div>
        ${pyq && pdf && !own && ((u.pages ?? 1) > 1 || u.bundle_id) ? html`<button type="button" class="btn ghost sm" data-cuts>Fix the cuts</button>` : ''}
        <div class="decide"><p class="left" role="status"></p><p class="say" role="status"></p>
        ${own ? html`<div class="notice info">This is your own upload. Another moderator decides.</div>`
          : html`<div class="acts"><button class="btn" type="button" data-do="approve" ${scanned ? '' : raw('disabled title="Files that were never scanned cannot be published"')}>✓ ${best ? 'Publish instead' : 'Publish'} <small>3 tokens</small></button>
            ${pyq ? html`<button class="btn yellow" type="button" data-do="effort">★ Good effort <small>1 token</small></button>` : ''}<button class="btn red" type="button" data-do="reject">✕ Reject <small>0 tokens</small></button></div>`}</div></div></article>`;
  }
  const waiting = (u: UploadRow | undefined): u is UploadRow => !!u?.submitted_at && u.status === 'prepared';
  app.get('/moderate/:id/panel', staff(async (req, reply, s) => {
    const u = await submitted(req);
    if (!waiting(u)) throw new HttpProblem(409, 'not_reviewable', 'Somebody else has already decided this one');
    return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send((await panel(u, s)).s);
  }));

  app.get('/moderate/view', staff(async (req, reply, s) => {
    const q = (req.query as { id?: string | string[] }).id;
    const ids = [...new Set(Array.isArray(q) ? q : [q ?? ''])].slice(0, MAX_COMPARE);
    const found = await Promise.all(ids.map((id) => getUpload(pool, id)));
    const rows = found.filter(waiting);
    if (!rows.length) return reply.redirect('/moderate');
    const code = rows[0]!.course;
    const rest = (await waitingIn(pool, code, s.sub)).map((u) => u.id).filter((id) => !ids.includes(id));
    return d.send(reply, req, rows.length === 1 ? rows[0]!.title : `Comparing ${rows.length} files`, 'moderate', html`
      <div class="folderhead"><a class="btn ghost sm" href="/moderate/c/${code}">Back to ${code}</a>
        ${rows.length > 1 ? html`<label class="sync"><input type="checkbox" id="sync"> Scroll all files together</label>` : html`<span class="muted">${rest.length ? `${rest.length} more waiting in ${code}` : `The last one in ${code}`}</span>`}</div>
      <div class="desk n${rows.length}" data-next="${rest[0] ?? ''}">${await Promise.all(rows.map((u) => panel(u, s)))}</div>${await tools(s, code)}`, { wide: true });
  }));

  app.get('/moderate/:id/thumb', staff(async (req, reply) => {
    const u = await submitted(req);
    if (!u.thumbnail_key) throw new HttpProblem(404, 'not_found', 'Not found');
    return reply.header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=3600').type('image/png').send((await store.getObject(u.bucket, u.thumbnail_key)).body);
  }));

  // ?original=1 as uploaded, ?blank=1 without the footer text (the review page prints it live), otherwise exactly what gets published
  app.get('/moderate/:id/file', staff(async (req, reply, s) => {
    const u = await submitted(req);
    const q = req.query as { original?: string; blank?: string; whole?: string };
    await pool.query(`INSERT INTO moderation.audit_log (actor_id, action, upload_id) VALUES ($1, 'view', $2)`, [s.sub, u.id]);
    if (q.whole === '1') { const { source } = await cutsOf(pool, u); return d.streamFile(reply, source.bucket, source.cleaned_key ?? source.object_key, source, 'inline'); }
    const original = q.original === '1';
    if (original && originalGone(u)) throw new HttpProblem(404, 'original_deleted', 'The original is gone', 'The person who uploaded it deleted their account. The published copy stays in the library.');
    // a paper cut out of a bundle has no original of its own: the bundle is
    const whole = original && u.bundle_id ? await getUpload(pool, u.bundle_id) : undefined;
    if (whole) return d.streamFile(reply, whole.bucket, whole.cleaned_key ?? whole.object_key, whole, 'inline');
    const key = original ? u.object_key : q.blank === '1' ? u.cleaned_key ?? u.object_key : publishKey(u);
    return d.streamFile(reply, u.bucket, key, u, (original ? u.content_type : publishType(u)) === 'application/pdf' ? 'inline' : 'attachment');
  }));

  /** Form posts redirect; the review page asks for JSON and stays where it is. */
  const act = (done: string, fn: (s: Session, id: string, body: Record<string, unknown>) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    const json = String(req.headers.accept ?? '').includes('application/json');
    try {
      const s = req.session;
      if (!s) throw new HttpProblem(401, 'unauthenticated', 'Please sign in');
      const body = (req.body ?? {}) as Record<string, unknown>;
      d.csrfOk(req, s, body.csrf);
      const { id } = req.params as { id: string };
      await submitted(req);
      const more = await fn(s, id, body);
      req.log.info({ sub: s.sub, upload_id: id, action: done }, 'moderation');
      return json ? reply.send({ ok: true, ...(more && typeof more === 'object' ? more : {}) }) : reply.redirect(`/moderate?done=${done}`, 303);
    } catch (err) {
      if (json && err instanceof HttpProblem) return reply.status(err.status).type('application/problem+json').send({ title: err.title, detail: err.detail, status: err.status, code: err.code });
      throw err;
    }
  };
  const deps = { config, pool, store };
  app.post('/moderate/:id/approve', act('approved', (s, id, b) => approve(deps, s, id, { seen: numbers(b.seen), ticked: String(b.ticked ?? '').split(','), replace: b.replace === '1' })));
  app.post('/moderate/:id/reject', act('rejected', async (s, id, b) => { if (b.stop === '1') await stopReading(pool, id); return reject(deps, s, id, String(b.reason ?? ''), false, b.stop === '1' ? 15 : 4); }));
  app.post('/moderate/:id/back', act('queue_back', (s, id, b) => pushBack(deps, s, id, String(b.ids ?? '').split(',').filter((x) => UUID_RE.test(x)).slice(0, 200))));
  app.post('/moderate/:id/effort', act('effort', async (s, id, b) => { const u = await getUpload(pool, id), said = String(b.reason ?? '').trim(); return reject(deps, s, id, said || (u && await paperAt(pool, u.course, u.year, u.exam_type ?? '') ? 'This paper is already published, from a better copy.' : 'This copy could not be published.'), true); }));
  app.post('/moderate/:id/undo', act('undone', (s, id) => undo(deps, s, id)));
  app.post('/moderate/:id/details', act('edited', async (s, id, b) => ('exam' in b ? editDetails(deps, s, id, await paperFacts(pool, String(b.course ?? ''), String(b.exam ?? ''), Number(b.year))) : editMaterial(deps, s, id, await materialFacts(pool, b)))));
  app.post('/moderate/:id/cuts', act('cut', async (s, id, b) => {
    let parts: unknown;
    try { parts = JSON.parse(String(b.parts)); } catch { throw new HttpProblem(400, 'invalid_request', 'These pages do not fit the file'); }
    return { papers: await recut(deps, s, id, parts) };
  }));
  /** what the strip shows: the undecided papers of the file, and what the app thinks */
  app.get('/moderate/:id/cuts', staff(async (req, reply) => {
    const u = await submitted(req);
    const c = await cutsOf(pool, u);
    const alone = !u.bundle_id && c.source.page_heads?.length ? findStarts(c.source.page_heads) : undefined;
    return reply.header('cache-control', 'no-store').send({ pages: c.source.pages ?? 1, parts: c.parts, removed: c.removed, starts: alone?.starts ?? null, maybe: alone?.maybe ?? [] });
  }));
  app.post('/moderate/link', d.guard(async (req, reply, s) => {
    const b = (req.body ?? {}) as { csrf?: unknown; id?: unknown; ok?: unknown; back?: unknown };
    d.csrfOk(req, s, b.csrf);
    await decideLink(deps, s, String(b.id ?? ''), b.ok === '1');
    return b.back ? reply.redirect(`/material/c/${encodeURIComponent(normalizeCode(String(b.back)))}`, 303) : reply.send({ ok: true });
  }));
  app.post('/moderate/queue', d.guard(async (req, reply, s) => {
    const b = (req.body ?? {}) as { csrf?: unknown; ids?: unknown };
    d.csrfOk(req, s, b.csrf);
    await orderQueue(deps, s, String(b.ids ?? '').split(',').filter((x) => UUID_RE.test(x)).slice(0, 200));
    return reply.send({ ok: true });
  }));
  app.post('/moderate/:id/footer', act('edited', (s, id, b) => editFooter({ config, pool }, s, id, String(b.name ?? ''), String(b.quote ?? ''))));
  app.get('/moderate/:id/state', staff(async (req, reply) => {
    const u = await submitted(req);
    return reply.header('cache-control', 'no-store').send({ status: u.status, stamped: !!u.stamped_at });
  }));
}
