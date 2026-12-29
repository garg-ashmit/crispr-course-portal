// The language check for names and quotes. ONE implementation: the browser uses it while typing, the server (src/content/language.ts) decides.
// workers/content_workers/job/blocked_words.txt holds the same words for the text inside documents; a test keeps the two lists equal.
// Three answers: 'blocked' (refused), 'unsure' (allowed, but a moderator is told), 'clean'.
export const BLOCKED = ('anal arse arsehole ass asshole azz bastard biatch bitch bitches blowjob bollocks boner boobs btch bullshit clit cock cocksucker cum cunt dick dickhead dildo '
  + 'dyke fag faggot fck fcuk fuck fucked fucker fucking fuckoff fuk goddamn handjob hooker horny jackass jerkoff jizz milf mofo motherfucker nigga nigger orgasm penis phuck piss '
  + 'porn prick pussy rape rapist retard shit shitty slut tits twat vagina wank wanker whore '
  + 'behenchod bhenchod bhosadi bhosadike bhosdi bhosdike bhosdiwale bkl bsdk chinal chod chodu chut chutiya chutiye chutmarike gaand gand gandu harami haramkhor '
  + 'haramzada haramzade jhaat jhant jhaatu kutiya lauda laude lavda lavde lawda loda lodu lund madarchod madharchod mkc randi raand tatte '
  + 'aaizavnya bhadkhau bhadva bhadwa bhadwe bhikarchot chutmarichya gandmasti lavdya zavadya zavnya '
  + 'भोसडी भोसडीके चूतिया चुतिया गांड गांडू लंड लौडा मादरचोद बहनचोद भेनचोद रंडी हरामी झवाडया').split(' ');
const SET = new Set(BLOCKED);
const DOUBTFUL = new Set('mc bc wtf stfu gtfo lmfao mf hell damn sexy sex kutta kamina kamine saala sala'.split(' ')); // initials or slang: a person decides
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '€': 'e', а: 'a', е: 'e', о: 'o', с: 'c', р: 'p', х: 'x', у: 'y', і: 'i' };
const letters = (w) => [...w.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()].map((c) => LEET[c] ?? c).join('');
const plain = (w) => letters(w).replace(/[^\p{L}\p{M}]/gu, '');
const known = (p) => p.length > 2 && (SET.has(p) || SET.has(p.replace(/(.)\1+/gu, '$1')) || SET.has(p.replace(/(.)\1{2,}/gu, '$1$1')));
const HIDDEN = /[*#%?•×~]/;

/** f*ck, sh#t, ch*tiya: symbols standing in for letters. Mostly visible = blocked, mostly hidden (f***) = unsure. */
function hidden(w) {
  const t = letters(w).replace(/^[^\p{L}*#%?•×~]+|[^\p{L}*#%?•×~]+$/gu, '');
  if (!HIDDEN.test(t) || !/^\p{L}/u.test(t)) return '';
  const seen = t.replace(/[^\p{L}\p{M}]/gu, '').length;
  const rx = new RegExp(`^${[...t].map((c) => (HIDDEN.test(c) ? '[\\p{L}\\p{M}]' : /[\p{L}\p{M}]/u.test(c) ? c : '')).join('')}$`, 'u');
  if (!BLOCKED.some((b) => b.length > 2 && rx.test(b))) return /^\p{L}[*#]{2,}\p{L}*$/u.test(t) ? 'unsure' : '';
  return seen >= 2 && seen * 2 >= [...t].length ? 'blocked' : 'unsure';
}

/** [start, end, 'blocked' | 'unsure'] of everything that is not clean. */
export function findings(text) {
  const out = [];
  const words = [...text.matchAll(/\S+/gu)];
  for (const m of words) {
    const h = hidden(m[0]);
    if (known(plain(m[0]))) { out.push([m.index, m.index + m[0].length, 'blocked']); continue; }
    if (h) { out.push([m.index, m.index + m[0].length, h]); continue; }
    for (const p of m[0].matchAll(/[\p{L}\p{M}\p{N}@$!|€]+/gu)) {
      const q = plain(p[0]);
      if (known(q)) out.push([m.index + p.index, m.index + p.index + p[0].length, 'blocked']);
      else if (DOUBTFUL.has(q)) out.push([m.index + p.index, m.index + p.index + p[0].length, 'unsure']);
    }
  }
  // spelled out: f u c k, f.u.c.k
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])(?:[\p{L}\p{N}@$!][\s._*-]+){2,}[\p{L}\p{N}@$!](?![\p{L}\p{N}])/gu)) if (known(plain(m[0].replace(/[\s._*-]/g, '')))) out.push([m.index, m.index + m[0].length, 'blocked']);
  // torn apart: "fu ck". Also hits "the pen is", so a person decides
  words.forEach((m, i) => {
    const n = words[i + 1];
    if (!n) return;
    const [a, b] = [plain(m[0]), plain(n[0])];
    if (a && b && a.length <= 5 && b.length <= 5 && a.length + b.length > 3 && !known(a) && !known(b) && SET.has(a + b)) out.push([m.index, n.index + n[0].length, 'unsure']);
  });
  return out;
}
export const rate = (text) => { const f = findings(text); return f.some((x) => x[2] === 'blocked') ? 'blocked' : f.length ? 'unsure' : 'clean'; };
export const hasBlocked = (text) => rate(text) === 'blocked';
export function mask(text) {
  const c = text.split('');
  for (const [a, b, r] of findings(text)) if (r === 'blocked') for (let i = a; i < b; i++) if (c[i] !== ' ') c[i] = '*';
  return c.join('');
}
