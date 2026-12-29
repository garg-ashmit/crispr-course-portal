import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import yazl from 'yazl';
import {
  PROGRAMMES, academicYear, allCodes, countFiles, coursesOf, findCourses, folder, getCourse, normalizeCode, otherCourses, type Course, type Mode,
} from '../catalogue/service.js';
import { FOLDERS, videoOf, documentsOf, linksOf, modulesOf, suggestLink, syllabusOf, type Doc, type Link, type Module } from '../content/material.js';
import { studentOf } from '../catalogue/plan.js';
import { EXAM_TYPES, studentId, countDownload, isModerator, extOf, publishType, safeName, searchPublished, type UploadRow } from '../content/service.js';
import { HttpProblem } from '../problem.js';
import type { ObjectStore } from '../storage/object-store.js';
import type { Session } from './auth.js';
import { EXAM_LABEL, TYPE_LABEL, fmtBytes, html, raw, type Raw } from './layout.js';

export const MODE_COOKIE = 'cp_mode';
const NAME: Record<Mode, string> = { pyq: 'PYQs', material: 'Course material' };
const PLACE_COOKIE = 'cp_place';
export interface LibraryDeps {
  oidcIssuer: string;
  pool: Pool;
  readPool: Pool;
  store: ObjectStore;
  send(reply: FastifyReply, req: FastifyRequest, title: string, active: string, body: Raw, extra?: { mode?: Mode }): Promise<FastifyReply>;
  /** signed-in only */
  guard(fn: (req: FastifyRequest, reply: FastifyReply, s: Session) => Promise<unknown>): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** signed-in only when BROWSE_REQUIRES_LOGIN is on */
  csrfOk(req: FastifyRequest, s: Session, token: unknown): void;
  browse(fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/** Path of every file inside the zip: CSL301/2024-25/End sem - title.pdf. Names are made unique. */
export function zipPaths(mode: Mode, code: string, rows: UploadRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((u) => {
    const dir = mode === 'pyq' ? academicYear(u.year) : safeName(TYPE_LABEL[u.type] ?? u.type);
    const name = mode === 'pyq' ? `${safeName(EXAM_LABEL[u.exam_type ?? 'other'] ?? 'Exam')} - ${safeName(u.title)}` : `${u.module ? `Module ${u.module} - ` : ''}${safeName(u.title)} (${academicYear(u.year)})`;
    const base = `${safeName(code)}/${dir}/${name}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `${base}${n > 1 ? ` ${n}` : ''}.${extOf(publishType(u))}`;
  });
}

export function libraryRoutes(app: FastifyInstance, d: LibraryDeps): void {
  const { pool, readPool, store } = d;

  const fileCard = (u: UploadRow, label: string) => html`<a class="file" href="/items/${u.id}">
      <span class="sheet">${u.thumbnail_key ? html`<img src="/items/${u.id}/thumb" alt="" loading="lazy" decoding="async">` : html`<b>${extOf(publishType(u)).toUpperCase()}</b>`}</span>
      <span class="cap"><b>${label}</b><span>${u.title}</span><small>${fmtBytes(Number(u.size_bytes ?? 0))} · ${u.download_count} downloads${u.votes ? ` · ${u.votes} helpful` : ''}</small></span></a>`;
  const courseCard = (mode: Mode, c: Course) => html`<a class="course ${c.files ? '' : 'empty'}" href="/${mode}/c/${c.code}">
      <b>${c.code}</b><span>${c.title || 'Not in the official course list'}</span><small>${c.files ? `${c.files} file${c.files === 1 ? '' : 's'}` : 'Nothing yet'}</small></a>`;

  const docName = (x: Doc) => `${x.kind === 'scheme' ? 'Scheme' : x.kind === 'elective' ? 'Electives' : 'Syllabus'} ${x.batch}`;

  /** the folders of one course: syllabus first, then everything students need, by module where that makes sense */
  function materialPage(code: string, rows: UploadRow[], mods: Module[], syl: Awaited<ReturnType<typeof syllabusOf>>, links: Link[], papers: number, s: Session | undefined): Raw {
    const add = (type: string) => html`<a class="btn ghost sm" href="/upload?side=material&course=${code}&kind=${type}">Add</a>`;
    const cards = (l: UploadRow[]) => html`<div class="files">${l.map((u) => fileCard(u, academicYear(u.year)))}</div>`;
    const best = (l: UploadRow[]) => [...l].sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0) || (b.readability ?? 0) - (a.readability ?? 0) || Number(b.download_count) - Number(a.download_count));
    const byModule = (l: UploadRow[]) => [...mods.map((m) => [`Module ${m.no}: ${m.title}`, l.filter((u) => u.module === m.no)] as const), ['Whole course', l.filter((u) => u.module === 0)] as const,
      [mods.length ? 'Module not known' : 'Files', l.filter((u) => u.module === null || (u.module > 0 && !mods.some((m) => m.no === u.module)))] as const].filter(([, x]) => x.length);
    const moderator = !!s && isModerator(s);
    return html`
      <details class="block year" open id="syllabus"><summary><h2>Syllabus</h2><small>${mods.length ? `${mods.length} modules` : ''}</small></summary>
        ${mods.length ? html`<ol class="mods">${mods.map((m) => html`<li><details><summary>${m.title}</summary><p>${m.topics}</p></details></li>`)}</ol>` : html`<p class="muted">The official documents list no modules for ${code}.</p>`}
        ${syl ? html`<p class="muted">From the ${PROGRAMMES[syl.programme]} syllabus ${syl.batch}, page ${syl.from_page}${syl.to_page > syl.from_page ? ` to ${syl.to_page}` : ''}. Other branches and batches can differ.</p>
          <div class="acts"><button type="button" class="btn ghost sm" id="showsyl" data-doc="${syl.id}" data-from="${syl.from_page}" data-to="${syl.to_page}" aria-expanded="false">Show the official pages</button><a class="btn ghost sm" href="/official/${syl.id}.pdf" target="_blank" rel="noopener">Open the whole document</a></div><div id="sylpages" hidden></div>` : ''}</details>
      ${FOLDERS.map((f) => { const l = best(rows.filter((u) => u.type === f.type)); const book = f.type === 'book'; const n = l.length + (book ? links.length : 0);
        if (!n && f.type === 'other') return '';
        return html`<details class="block year" ${n || book || f.type === 'assignment' ? raw('open') : ''}><summary><h2>${f.title}</h2><small>${n ? `${n} ${book && links.length ? (n === 1 ? 'entry' : 'entries') : n === 1 ? 'file' : 'files'}` : 'Nothing yet'}</small></summary>
          ${f.modules ? byModule(l).map(([t, x]) => html`<h3>${t}</h3>${cards(x)}`) : l.length ? cards(l) : ''}
          ${f.type === 'assignment' ? html`<p><a href="/pyq/c/${code}">Question papers of ${code} (${papers})</a></p>` : ''}
          ${book ? html`${links.length ? html`<ul class="links">${links.map((x) => html`<li><a href="${x.url}" target="_blank" rel="noopener noreferrer nofollow">${x.title}</a> ${videoOf(x.url) ? html`<button type="button" class="play" data-video="${videoOf(x.url)}" data-title="${x.title}">▶ Play here</button> ` : ''}<small>${new URL(x.url).hostname}${x.module ? `, module ${x.module}` : ''}</small>
              ${moderator && x.user_id !== s!.sub ? html`<form method="post" action="/moderate/link"><input type="hidden" name="csrf" value="${s!.csrf}"><input type="hidden" name="id" value="${x.id}"><input type="hidden" name="back" value="${code}"><button class="btn ghost sm" type="submit">Remove</button></form>` : ''}</li>`)}</ul>` : ''}
            ${s ? html`<details class="suggest"><summary>Suggest a link</summary><form class="stack" method="post" action="/material/c/${code}/links"><input type="hidden" name="csrf" value="${s.csrf}">
              <p class="muted">A free book, an NPTEL course, a good video. Only what may be shared: no copied books. Class recordings only with the teacher’s permission. A moderator opens every link.</p>
              <label>Title<input name="title" required minlength="3" maxlength="120" placeholder="NPTEL: Operating Systems, IIT Madras"></label><label>Address<input name="url" type="url" required maxlength="500" placeholder="https://"></label>
              ${mods.length ? html`<label>Module<select name="module"><option value="">Not sure</option><option value="0">Whole course</option>${mods.map((m) => html`<option value="${m.no}">${m.no}. ${m.title}</option>`)}</select></label>` : ''}<button class="btn sm" type="submit">Send</button></form></details>` : ''}` : ''}
          <div class="acts">${add(f.type)}</div></details>`; })}`;
  }

  const index = (mode: Mode) => d.browse(async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const term = (q.q ?? '').trim().slice(0, 80);
    // first your own branch and semester; what you choose yourself counts until the browser is closed
    const me = req.session ? studentOf(studentId(req.session) ?? '', new Date()) : undefined;
    const was = /^([A-Z]{3})\.([1-8])$/.exec(req.cookies[PLACE_COOKIE] ?? '');
    const programme = [q.p, was?.[1], me?.programme].find((p) => p && p in PROGRAMMES) ?? 'CSE';
    if (!req.headers['x-prefetch']) reply.setCookie(MODE_COOKIE, mode, { path: '/', sameSite: 'lax', maxAge: 31536000 });
    const search = html`<form class="find" method="get" action="/${mode}" role="search">
        <input id="q" name="q" type="search" value="${term}" autocomplete="off" aria-label="Search courses" aria-controls="hits"
          placeholder="Course name or code: operating systems, CSL207, dbms..." data-mode="${mode}"><button class="btn" type="submit">Search</button>
        <div id="hits" class="hits" hidden></div></form>`;
    const head = html`<div class="hero"><h1>${NAME[mode]}</h1><p class="lead">${mode === 'pyq'
      ? 'Previous-year question papers, sorted by course, year and exam.' : 'Syllabus, notes, slides, assignments and lab files, sorted by course and module.'} Spelling mistakes are fine.</p>${search}</div>`;

    if (term) {
      const [hits, found] = await Promise.all([
        findCourses(readPool, mode, term, 12), searchPublished(readPool, { q: term, side: mode, limit: 24 })]);
      return d.send(reply, req, `${term} · ${NAME[mode]}`, mode, html`${head}
        ${hits.length ? html`<section class="block"><h2>Courses</h2><div class="courses">${hits.map((c) => courseCard(mode, c))}</div></section>` : ''}
        ${found.items.length ? html`<section class="block"><h2>Files</h2><div class="files">${found.items.map((u) => fileCard(u, `${u.course} · ${academicYear(u.year)}`))}</div></section>` : ''}
        ${!hits.length && !found.items.length ? html`<div class="soft"><b>Nothing matches "${term}".</b> <span class="muted">Try the course code, or fewer words.</span></div>` : ''}`,
      { mode });
    }
    const [list, other, docs] = await Promise.all([coursesOf(readPool, mode, programme), otherCourses(readPool, mode), documentsOf(readPool, programme)]);
    const sems = [1, 2, 3, 4, 5, 6, 7, 8, 0].map((n) => [n, list.filter((c) => c.semester === n)] as const).filter(([, l]) => l.length);
    const last = Math.max(...sems.map(([n]) => n));
    const want = Number(q.s ?? was?.[2] ?? me?.semester ?? 1);
    const sem = sems.some(([n]) => n === want && n > 0) ? want : want > last ? last : 1;            // the last semesters have electives only
    if ((q.s || q.p) && !req.headers['x-prefetch']) reply.setCookie(PLACE_COOKIE, `${programme}.${sem}`, { path: '/', sameSite: 'lax' });
    const show = (n: number) => sems.find(([k]) => k === n)?.[1] ?? [];
    const mine = (n: number) => me?.programme === programme && me.semester === n;
    return d.send(reply, req, NAME[mode], mode, html`${head}
      <nav class="tabs" aria-label="Branch">${Object.entries(PROGRAMMES).map(([k, v]) => html`<a href="/${mode}?p=${k}" class="${k === programme ? 'on' : ''}" title="${v}">${k}</a>`)}</nav>
      ${docs.length ? html`<div class="docs"><span>Official documents for ${PROGRAMMES[programme]}:</span>${docs.map((x) => html`<a href="/official/${x.id}.pdf" target="_blank" rel="noopener">${docName(x)}</a>`)}</div>` : ''}
      <section class="block" id="sem" data-place="${programme}.${sem}"><nav class="tabs" aria-label="Semester">${sems.filter(([n]) => n > 0).map(([n]) => html`<a href="/${mode}?p=${programme}&s=${n}" data-s="${n}" class="${n === sem ? 'on' : ''}" ${mine(n) ? raw('title="Your semester"') : ''} ${n === sem ? raw('aria-current="page"') : ''}>Semester ${n}</a>`)}</nav>
        ${sems.filter(([n]) => n > 0).map(([n, l]) => html`<div class="courses" data-sem="${n}" ${n === sem ? '' : raw('hidden')}>${l.map((c) => courseCard(mode, c))}</div>`)}</section>
      ${show(0).length ? html`<section class="block"><h2>Electives</h2><div class="courses">${show(0).map((c) => courseCard(mode, c))}</div></section>` : ''}
      ${other.length ? html`<section class="block"><h2>Other courses</h2><div class="courses">${other.map((c) => courseCard(mode, c))}</div></section>` : ''}`, { mode });
  });

  const open = (mode: Mode) => d.browse(async (req, reply) => {
    const code = normalizeCode((req.params as { code: string }).code);
    const twin: Mode = mode === 'pyq' ? 'material' : 'pyq';
    const [course, rows, there] = await Promise.all([getCourse(readPool, code), folder(readPool, mode, code), countFiles(readPool, twin, code)]);
    if (!course && !rows.length && !there) throw new HttpProblem(404, 'not_found', 'No such course', `There is no course ${code.slice(0, 20)}.`);
    if (code !== (req.params as { code: string }).code) return reply.redirect(`/${mode}/c/${encodeURIComponent(code)}`);
    if (!req.headers['x-prefetch']) reply.setCookie(MODE_COOKIE, mode, { path: '/', sameSite: 'lax', maxAge: 31536000 });
    const exam = (u: UploadRow) => EXAM_TYPES.indexOf((u.exam_type ?? 'other') as (typeof EXAM_TYPES)[number]);
    const groups: [string, UploadRow[]][] = [...new Set(rows.map((u) => u.year))].map((y) => [academicYear(y), rows.filter((u) => u.year === y).sort((a, b) => exam(a) - exam(b))]);
    const material = mode === 'material' ? materialPage(code, rows, ...await Promise.all([modulesOf(readPool, code), syllabusOf(readPool, code), linksOf(readPool, code)]), there, req.session) : undefined;
    const sent = (req.query as { link?: string }).link === 'sent';
    const bytes = rows.reduce((a, u) => a + Number(u.size_bytes ?? 0), 0);
    return d.send(reply, req, `${code} · ${NAME[mode]}`, mode, html`
      <div class="folderhead"><div><a class="muted" href="/${mode}">${NAME[mode]}</a><h1>${code} <span>${course?.title ?? ''}</span></h1></div>
        <div class="acts">${rows.length ? html`<a class="btn dark" href="/${mode}/c/${code}/zip" download>Download all (${rows.length}, ${fmtBytes(bytes)})</a>` : ''}
          <a class="btn ghost" href="/upload?side=${mode}&course=${code}">Add ${mode === 'pyq' ? 'a paper' : 'material'}</a></div></div>
      ${sent ? html`<div class="notice ok">Thank you! A moderator opens the link first, then it appears here.</div>` : ''}
      ${material ?? (rows.length ? groups.map(([g, l]) => html`<details class="block year" open><summary><h2>${g}</h2><small>${l.length} file${l.length === 1 ? '' : 's'}</small></summary>
          <div class="files">${l.map((u) => fileCard(u, mode === 'pyq' ? EXAM_LABEL[u.exam_type ?? 'other'] ?? 'Exam' : academicYear(u.year)))}</div></details>`)
        : html`<div class="soft"><b>Nothing here yet.</b> <span class="muted">Be the first to add ${mode === 'pyq' ? 'a question paper' : 'material'} for ${code}.</span></div>`)}
      <a class="twin" href="/${twin}/c/${code}">Open this folder in ${NAME[twin]}${raw(` <b>${there}</b>`)}</a>`,
    { mode });
  });

  for (const mode of ['pyq', 'material'] as const) {
    app.get(`/${mode}`, index(mode));
    app.get(`/${mode}/c/:code`, open(mode));

    // The whole folder as one zip, streamed file by file. Files are stored, not compressed: PDFs do not shrink and it costs no CPU.
    app.get(`/${mode}/c/:code/zip`, d.guard(async (req, reply) => {
      const code = normalizeCode((req.params as { code: string }).code);
      const rows = (await folder(readPool, mode, code)).filter((u) => u.published_key);
      if (!rows.length) throw new HttpProblem(404, 'not_found', 'This folder is empty');
      const paths = zipPaths(mode, code, rows);
      const zip = new yazl.ZipFile();
      (zip as unknown as NodeJS.EventEmitter).on('error', (err: Error) => { req.log.error({ err }, 'zip failed'); reply.raw.destroy(); });
      rows.forEach((u, i) => zip.addReadStreamLazy(paths[i]!, { compress: false, mtime: u.decided_at ?? u.created_at }, (cb) => {
        store.getObject(u.published_bucket!, u.published_key!).then((o) => cb(null, o.body), (err: Error) => cb(err, undefined as never));
      }));
      zip.end();
      await Promise.all(rows.map((u) => countDownload(pool, u.id).catch(() => undefined)));
      return reply.header('content-disposition', `attachment; filename="${safeName(code)}-${mode}.zip"`).header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private, no-store').type('application/zip').send(zip.outputStream);
    }));
  }

  app.post('/material/c/:code/links', d.guard(async (req, reply, s) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    d.csrfOk(req, s, b.csrf);
    const code = normalizeCode((req.params as { code: string }).code);
    if (!await getCourse(pool, code)) throw new HttpProblem(404, 'not_found', 'No such course');
    await suggestLink(pool, s, code, b);
    return reply.redirect(`/material/c/${code}?link=sent`, 303);
  }));

  // Every code on one page; public/assets/app.js filters it while typing.
  app.get('/codes', d.browse(async (req, reply) => {
    const rows = await allCodes(readPool);
    const dept = (c: string) => (/^CS/.test(c) ? 'Computer Science' : /^EC/.test(c) ? 'Electronics and Communication' : 'Basic Sciences and general courses');
    return d.send(reply, req, 'Course codes', 'codes', html`<div class="hero"><h1>Course codes</h1><p class="lead">All ${rows.length} codes. Older papers carry older codes: the same course under another code is shown next to it.</p>
        <input id="codefilter" type="search" placeholder="Type a name or a code" aria-label="Filter the codes" autocomplete="off" style="max-width:480px"></div>
      ${['Computer Science', 'Electronics and Communication', 'Basic Sciences and general courses'].map((g) => html`<section class="block codes"><h2>${g}</h2><div class="codelist">${rows.filter((r) => dept(r.code) === g).map((r) => html`<div class="code" data-t="${`${r.code} ${r.title} ${r.same.join(' ')}`.toLowerCase()}">
        <b>${r.code}</b><span>${r.title}${r.same.length ? html` <small>also ${r.same.map((s, i) => html`${i ? ', ' : ''}${s}`)}</small>` : ''}</span>
        <a href="/pyq/c/${r.code}" aria-label="PYQs of ${r.code}">${r.papers ? `${r.papers} PYQ${r.papers === 1 ? '' : 's'}` : 'PYQs'}</a><a href="/material/c/${r.code}" aria-label="Material of ${r.code}">${r.material ? `${r.material} material` : 'Material'}</a></div>`)}</div></section>`)}
      <p class="soft" id="nocode" hidden>No code or name matches.</p>`, {});
  }));

  // Suggestions while typing (public/assets/app.js).
  app.get('/search.json', d.browse(async (req, reply) => {
    const q = req.query as { q?: string; side?: string };
    return reply.header('cache-control', 'private, max-age=30').send({ courses: await findCourses(readPool, q.side === 'material' ? 'material' : 'pyq', String(q.q ?? '')) });
  }));

  app.get('/', async (req, reply) => reply.redirect(req.cookies[MODE_COOKIE] === 'material' ? '/material' : '/pyq'));
  app.get('/browse', async (req, reply) => {                       // old links
    const q = req.query as { q?: string; course?: string };
    if (q.course) return reply.redirect(`/pyq/c/${encodeURIComponent(normalizeCode(q.course))}`);
    return reply.redirect(`/pyq${q.q ? `?q=${encodeURIComponent(q.q)}` : ''}`);
  });
}
