// Course page: videos, and the official syllabus pages of this course, drawn from the big document only when somebody asks for them.
import { Pages, el, openPdf } from '/assets/pages.js';

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('#showsyl');
  if (!b) return;
  const box = document.getElementById('sylpages');
  box.hidden = !box.hidden;
  b.setAttribute('aria-expanded', String(!box.hidden));
  b.textContent = box.hidden ? 'Show the official pages' : 'Hide the official pages';
  if (box.childElementCount) return;
  const [from, to] = [Number(b.dataset.from), Number(b.dataset.to)];
  new Pages(box).show(openPdf(`/official/${b.dataset.doc}.pdf`), 0, Array.from({ length: to - from + 1 }, (_, i) => from + i));
});

// "Play here" next to a video link. The player is loaded only after the click, so nobody is followed for opening a course page.
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-video]');
  if (!b) return;
  const src = b.dataset.video;
  const player = src.startsWith('https://www.youtube-nocookie.com/')
    ? el('iframe', { src: `${src}${src.includes('?') ? '&' : '?'}autoplay=1&rel=0`, title: b.dataset.title, allow: 'autoplay; fullscreen; picture-in-picture', allowFullscreen: true, referrerPolicy: 'strict-origin-when-cross-origin' })
    : el('video', { src, controls: true, autoplay: true });
  const d = el('dialog', { class: 'film', 'aria-label': b.dataset.title }, el('div', {}, b.dataset.title, el('button', { type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, '×')), player);
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (x) => { if (x.target === d) d.close(); });
  document.body.append(d);
  d.showModal();
});
