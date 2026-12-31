// Pages change without a reload: the server's page is fetched and only its content is put in place. Every address still works on its own, and anything
// unexpected (signed out, an error, another kind of page) falls back to a normal page load.
const SOFT = /^\/(?:|codes|my|gpa|docs|items\/[0-9a-f-]{36}|(?:pyq|material)(?:\/c\/[^/]+)?)$/;
const store = window.sessionStorage;
const side = (path = location.pathname) => /^\/(pyq|material)(\/|$)/.exec(path)?.[1];
const remember = () => {
  try { history.replaceState({ ...history.state, y: scrollY }, ''); if (side()) { store.setItem(`at:${side()}`, location.pathname + location.search); store.setItem(`y:${side()}`, String(scrollY)); } } catch { /* private mode */ }
};
const soft = (url) => url.origin === location.origin && SOFT.test(url.pathname) && !url.hash;

const abs = (href) => new URL(href, location.href);
const INDEX = /^\/(pyq|material)$/;

const ready = new Map();           // pages fetched before they are needed: the lists for five minutes, everything else only for a moment
function get(href, ahead) {
  const url = abs(href);
  const had = ready.get(url.href);
  if (had && performance.now() - had.at < (INDEX.test(url.pathname) ? 300_000 : 15_000)) return had.page;
  const page = fetch(url, { headers: { accept: 'text/html', ...(ahead ? { 'x-prefetch': '1' } : {}) } }).then(async (r) => {
    if (!r.ok) ready.delete(url.href);
    return { url: new URL(r.url), html: r.headers.get('content-type')?.includes('text/html') ? await r.text() : '' };
  });
  page.catch(() => ready.delete(url.href));
  ready.set(url.href, { at: performance.now(), page });
  return page;
}

// Once a list is on the screen, the other branches and the other side are fetched quietly, one after the other, so a click shows them at once.
let quiet;
function ahead() {
  clearTimeout(quiet);
  if (/^\/(pyq|material)\/c\//.test(location.pathname) && !navigator.connection?.saveData && !document.getElementById('reader')) {
    setTimeout(() => { for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) document.head.append(Object.assign(document.createElement('link'), { rel: 'modulepreload', href: `/assets/${f}`, id: f === 'pdf.min.mjs' ? 'reader' : '' })); }, 600);
  }
  if (!INDEX.test(location.pathname) || navigator.connection?.saveData) return;
  quiet = setTimeout(async () => {
    const mine = turn;
    const list = [...document.querySelectorAll('main .tabs a[href]:not([data-s])')].map((a) => a.href);
    for (const href of [otherSide(side() === 'pyq' ? 'material' : 'pyq'), ...list]) {
      if (mine !== turn || document.hidden) return;                // somebody clicked: that goes first
      await get(href, true).catch(() => 0);
    }
  }, 400);
}

/** where the other side opens: where you left it, or else the same branch and semester */
function otherSide(to) {
  try { const last = store.getItem(`at:${to}`); const was = last && abs(last); if (was && soft(was) && side(was.pathname) === to) return last; } catch { /* private mode */ }
  const [p, n] = place();
  return p ? `/${to}?p=${p}&s=${n}` : `/${to}`;
}

const place = () => (document.getElementById('sem')?.dataset.place ?? '').split('.');
/** all semesters of the branch are on the page already: show one of them */
function semester(n) {
  const box = document.getElementById('sem');
  const panel = box?.querySelector(`[data-sem="${Number(n)}"]`);
  if (!panel) return false;
  box.querySelectorAll('[data-sem]').forEach((x) => { x.hidden = x !== panel; });
  box.querySelectorAll('.tabs a').forEach((a) => { const on = a.dataset.s === String(n); a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  box.dataset.place = `${place()[0]}.${n}`;
  return true;
}

/** the switch at the top stays in place; the chosen side is coloured at once */
function slide(to, here) {
  // the bar at the bottom of a phone shows one place only: a side, or another page such as the calculator
  if (here) document.querySelectorAll('.bb a').forEach((a) => { const on = a.dataset.side === to; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  document.querySelectorAll('.modes a').forEach((a) => { a.classList.toggle('on', a.dataset.side === to); if (here && a.dataset.side === to) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
}

// A page that arrives between pressing and releasing the button would take the click away: it waits until the button is up.
let down = false, up = () => {};
addEventListener('pointerdown', () => { down = true; }, true);
const lift = () => { down = false; setTimeout(() => up()); };
for (const e of ['pointerup', 'pointercancel']) addEventListener(e, lift, true);
addEventListener('blur', (e) => { if (e.target === window) lift(); });           // the window, not a link that loses the focus
const released = () => (down ? new Promise((r) => { up = r; setTimeout(r, 600); }) : undefined);

let turn = 0, slow, branch = false;            // branch: another branch is on its way
async function go(href, { push = true, y = null, page } = {}) {
  const to = abs(href);
  const n = to.searchParams.get('s');
  if (!page && n && INDEX.test(to.pathname) && to.pathname === location.pathname && !to.searchParams.has('q') && to.searchParams.get('p') === place()[0] && semester(n)) {
    if (branch) return;                                            // the branch that is coming opens on this semester
    turn += 1; clearTimeout(slow); document.getElementById('wait').classList.remove('on');
    if (push && to.search !== location.search) history.pushState({}, '', to.pathname + to.search);
    if (y !== null) scrollTo({ top: y, behavior: 'instant' });
    setCookies(to); remember(); ahead();
    return;
  }
  const mine = ++turn;
  branch = INDEX.test(to.pathname) && to.pathname === location.pathname && !n && to.searchParams.has('p');
  const wait = document.getElementById('wait');
  clearTimeout(slow);
  slow = setTimeout(() => wait.classList.add('on'), 200);
  try {
    const { url, html } = await (page ?? get(href));
    await released();
    if (mine !== turn) return;                                     // clicked something else meanwhile
    const doc = html && soft(url) ? new DOMParser().parseFromString(html, 'text/html') : null;
    const [main, nav] = [doc?.querySelector('main'), doc?.querySelector('.top .nav')];
    // the site was updated since this tab was opened: load the page with its new scripts
    const updated = doc && doc.getElementById('app')?.getAttribute('src') !== document.getElementById('app')?.getAttribute('src');
    if (!main || !nav || updated) { location.href = href; return; }
    const samePage = url.pathname === location.pathname;           // another branch or search: stay where you are
    const focus = document.activeElement?.closest?.('main a[href], .top a[href]')?.getAttribute('href');
    const sem = samePage && !url.searchParams.has('s') && place()[1];
    document.documentElement.classList.add('swapped');
    document.querySelector('main').replaceWith(document.adoptNode(main));
    document.querySelector('.top .nav').replaceWith(document.adoptNode(nav));
    for (const part of ['.bar2 .secs', '.bb']) { const [old, next] = [document.querySelector(part), doc.querySelector(part)]; if (old && next) old.replaceWith(document.adoptNode(next)); }
    document.title = doc.title;
    if (sem && !semester(sem)) semester([...document.querySelectorAll('[data-sem]')].at(-1)?.dataset.sem);
    if (push) history.pushState({}, '', url.pathname + url.search);
    const at = side(url.pathname);
    slide(at ?? document.querySelector('.modes a.on')?.dataset.side ?? 'pyq', !!at);
    if (!samePage || y !== null) scrollTo({ top: y ?? 0, behavior: 'instant' });
    const again = samePage && focus && [...document.querySelectorAll('main a[href], .top a[href]')].find((a) => a.getAttribute('href') === focus);
    (again || main).focus({ preventScroll: true });
    setCookies(url);
    init();
  } catch { if (mine === turn) location.href = href; } finally { if (mine === turn) { branch = false; clearTimeout(slow); wait.classList.remove('on'); } }
}
/** a page fetched ahead leaves no trace on the server; the visit itself does */
function setCookies(url) {
  const set = (k, v) => { document.cookie = `${k}=${v}; path=/; max-age=31536000; samesite=lax`; };
  if (side(url.pathname)) set('cp_mode', side(url.pathname));
  // the branch and semester somebody chose: until the browser is closed, then their own again
  const chosen = (url.searchParams.has('p') || url.searchParams.has('s')) && document.getElementById('sem')?.dataset.place;
  if (!chosen) return;
  document.cookie = `cp_place=${chosen}; path=/; samesite=lax`;
  for (const k of ready.keys()) if (INDEX.test(new URL(k).pathname) && !new URL(k).search) ready.delete(k);      // these depend on the choice
}

/** The phone menu. Without a script the address #menu opens it; here it never touches the address, so going back and changing pages stay as they are. */
const menu = (open) => { document.documentElement.classList.toggle('menu-open', open); if (open) document.querySelector('.drawer .close')?.focus(); else if (location.hash === '#menu') history.replaceState(history.state, '', location.pathname + location.search); };
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]');
  if (a?.getAttribute('href') === '#menu') { e.preventDefault(); menu(true); } else if (a?.closest('.drawer')) { if (a.getAttribute('href') === '#') e.preventDefault(); menu(false); }
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menu(false); });

const linkOf = (e) => { const a = e.target.closest?.('a[href]'); return a && !a.target && !a.getAttribute('href').startsWith('#') && !a.hasAttribute('download') && soft(new URL(a.href)) ? a : null; };
document.addEventListener('click', (e) => {
  document.querySelectorAll('.menu[open]').forEach((m) => { if (!m.contains(e.target) || e.target.closest('.drop a')) m.open = false; });
  const a = linkOf(e);
  if (!a || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  remember();
  // the other side of the site opens where you left it
  const to = a.dataset.side;
  if (to && to !== side()) { slide(to, true); go(otherSide(to), { y: Number(store.getItem(`y:${to}`)) || 0 }); return; }
  // show at once what was chosen, the courses follow
  if (a.matches('main .tabs a')) a.parentElement.querySelectorAll('a').forEach((x) => x.classList.toggle('on', x === a));
  go(a.href);
});
let rest;
document.addEventListener('pointerover', (e) => {
  clearTimeout(rest);
  const a = e.pointerType === 'mouse' && !navigator.connection?.saveData && linkOf(e);
  if (a && !a.dataset.side && !a.dataset.s && a.href !== location.href) rest = setTimeout(() => get(a.href, true), 70);
});
document.addEventListener('submit', (e) => {
  const f = e.target;
  if (f.matches('form.find')) { e.preventDefault(); remember(); go(`${new URL(f.action).pathname}?${new URLSearchParams(new FormData(f))}`); } else if (f.matches('form[data-soft]')) {
    e.preventDefault();
    ready.clear();
    go(location.href, { push: false, page: fetch(f.action, { method: 'POST', body: new URLSearchParams(new FormData(f)) }).then(async (r) => ({ url: new URL(r.url), html: await r.text() })) });
  }
});
addEventListener('popstate', (e) => { if (soft(new URL(location.href))) go(location.href, { push: false, y: e.state?.y ?? 0 }); else location.reload(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('.menu[open]').forEach((m) => { m.open = false; m.querySelector('summary').focus(); }); });
history.scrollRestoration = 'manual';
let still;
addEventListener('scroll', () => { clearTimeout(still); still = setTimeout(remember, 150); }, { passive: true });
addEventListener('pagehide', remember);

// Course suggestions while typing.
function courseSearch() {
  const q = document.getElementById('q');
  const hits = document.getElementById('hits');
  if (!q || !hits) return;
  let timer, ctl, at = -1;
  const close = () => { hits.hidden = true; at = -1; };
  const cell = (tag, text) => { const el = document.createElement(tag); el.textContent = text; return el; };
  const show = (list) => {
    hits.replaceChildren(...list.map((c) => {
      const a = document.createElement('a');
      a.href = `/${q.dataset.mode}/c/${encodeURIComponent(c.code)}`;
      a.append(cell('b', c.code), cell('span', c.title), cell('small', c.files ? `${c.files} file${c.files === 1 ? '' : 's'}` : ''));
      return a;
    }));
    at = -1;
    hits.hidden = !list.length;
  };
  q.addEventListener('input', () => {
    clearTimeout(timer);
    if (q.value.trim().length < 2) return close();
    timer = setTimeout(async () => {
      ctl?.abort();
      ctl = new AbortController();
      try {
        const r = await fetch(`/search.json?side=${q.dataset.mode}&q=${encodeURIComponent(q.value)}`, { signal: ctl.signal });
        if (r.ok && (r.headers.get('content-type') || '').includes('json')) show((await r.json()).courses);
      } catch { /* replaced by a newer search */ }
    }, 120);
  });
  q.addEventListener('keydown', (e) => {
    const items = [...hits.children];
    if (e.key === 'Escape') return close();
    if (hits.hidden || !items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      at = (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((el, i) => el.classList.toggle('at', i === at));
      items[at].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && at >= 0) { e.preventDefault(); items[at].click(); }
  });
  q.addEventListener('blur', () => setTimeout(close, 200));
}


// The course code list, filtered while typing.
function codeList() {
  const q = document.getElementById('codefilter');
  if (!q) return;
  const rows = [...document.querySelectorAll('.code')];
  const run = () => {
    const words = q.value.toLowerCase().replace(/([a-z])\s*-?\s*(\d)/g, '$1$2').split(/\s+/).filter(Boolean);
    let n = 0;
    rows.forEach((r) => { r.hidden = !words.every((w) => r.dataset.t.includes(w)); n += !r.hidden; });
    document.querySelectorAll('.codes').forEach((s) => { s.hidden = !s.querySelector('.code:not([hidden])'); });
    document.getElementById('nocode').hidden = n > 0;
  };
  q.addEventListener('input', run);
  run();
}

/** on a phone the row of branches or semesters scrolls sideways: show the chosen one */
function showChosen() {
  document.querySelectorAll('main .tabs').forEach((t) => { const on = t.querySelector('.on'); if (on && t.scrollWidth > t.clientWidth) t.scrollLeft = on.offsetLeft - (t.clientWidth - on.offsetWidth) / 2; });
}

function init() {
  courseSearch(); codeList(); showChosen(); ahead();
  // two pages with a program of their own, loaded only there
  const [viewer, gpa] = [document.getElementById('viewer'), document.getElementById('gpa')];
  const failed = (box) => (e) => { console.error(e); const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'This could not be opened. Press Ctrl + Shift + R to load the page again.'; box.replaceChildren(p); };
  if (viewer) import('/assets/viewer.js').then((m) => m.start(viewer)).catch(failed(viewer));
  if (gpa) import('/assets/gpa.js').then((m) => m.start(gpa, JSON.parse(document.getElementById('gpa-data').textContent))).catch(failed(gpa));
}
init();
if (history.state?.y) scrollTo({ top: history.state.y, behavior: 'instant' });

// Requests of one subject: tick up to four files, then compare them.
(() => {
  const form = document.getElementById('pick');
  if (!form) return;
  const boxes = [...form.querySelectorAll('input[type=checkbox]')];
  const go = document.getElementById('compare');
  const max = Number(form.dataset.max);
  const paint = () => {
    const n = boxes.filter((b) => b.checked).length;
    boxes.forEach((b) => { b.disabled = !b.checked && n >= max; });
    go.disabled = !n;
    go.textContent = n > 1 ? `Compare ${n} files` : n ? 'Open file' : 'Compare selected';
  };
  form.addEventListener('change', paint);
  addEventListener('pageshow', paint);
})();
