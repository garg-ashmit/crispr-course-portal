// Server-rendered pages in the Crispr One look.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

/** Changes whenever a script or style changes, so no browser keeps running an old one (app.js also compares it before it swaps a page in). */
const VERSION = (() => {
  const dir = new URL('../../public/assets/', import.meta.url);
  const h = createHash('sha256');
  for (const f of readdirSync(dir).filter((x) => /\.(js|css)$/.test(x)).sort()) h.update(f).update(readFileSync(new URL(f, dir)));
  return h.digest('hex').slice(0, 10);
})();
export const asset = (file: string): string => `/assets/${file}?v=${VERSION}`;

export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** tagged template: interpolations are escaped unless wrapped in raw() */
export class Raw { constructor(readonly s: string) {} }
export const raw = (s: string) => new Raw(s);
export function html(strings: TemplateStringsArray, ...vals: unknown[]): Raw {
  let out = strings[0]!;
  vals.forEach((v, i) => {
    const one = (x: unknown): string => (x instanceof Raw ? x.s : Array.isArray(x) ? x.map(one).join('') : x === false || x == null ? '' : esc(x));
    out += one(v) + strings[i + 1]!;
  });
  return new Raw(out);
}

export interface PageUser {
  name: string;
  roles: string[];
  csrf: string;
  moderator: boolean;
  exempt: boolean;
  /** moderators: uploads waiting for a decision */
  waiting: number;
  /** Crispr One's inbox, and how many unread notices are in it (undefined: not known) */
  inbox: string;
  unread?: number;
}

const CSS = `
@font-face{font-family:'Montserrat';font-style:normal;font-weight:400 800;font-display:swap;src:url("/assets/montserrat.woff2") format('woff2')}
*{box-sizing:border-box}
body{margin:0;background:#FFFFFF;color:#2B2B2B;font-family:'Montserrat',Helvetica,Arial,sans-serif}
a{color:#137A69}a:hover{color:#0F5F52}
.band{margin:0;padding:8px 16px;background:#FBEFD9;color:#7A4B00;font-size:13px;line-height:18px;font-weight:600;text-align:center}
.shell{min-height:100vh;display:flex;flex-direction:column}
.top{position:sticky;top:0;z-index:18;background:#FFFFFF}
.bar1{border-bottom:1px solid #E3E6E6}.bar1>div{max-width:1280px;height:64px;margin:0 auto;padding:0 24px;display:flex;align-items:center;gap:24px}
.brand{flex:none;display:flex;align-items:center;gap:10px;text-decoration:none;color:#4A4A4A;font-weight:700;font-size:18px;letter-spacing:.08em;white-space:nowrap}.brand img{width:17px;height:36px}
.nav{flex:1;display:flex;align-items:center;gap:4px;min-width:0}.nav .gap{flex:1}.nav .right{display:flex;align-items:center;gap:14px}
.nav>a.link{display:flex;align-items:center;height:64px;padding:0 14px;border-top:3px solid transparent;border-bottom:3px solid transparent;color:#5B6363;font-weight:600;font-size:14px;text-decoration:none;white-space:nowrap}
.nav>a.link:hover{color:#2B2B2B}.nav>a.link.on{color:#2B2B2B;border-bottom-color:#1FAE98}.out:after{content:"\\2197";margin-left:5px;font-size:12px}
.bar2{background:#F6F8F8;border-bottom:1px solid #E3E6E6}.bar2>div{max-width:1280px;margin:0 auto;padding:0 24px;height:56px;display:flex;align-items:center;gap:28px}
.bar2 a.sec{height:56px;display:flex;align-items:center;border-top:3px solid transparent;border-bottom:3px solid transparent;color:#5B6363;font-weight:600;font-size:14px;text-decoration:none;white-space:nowrap}.bar2 a.sec:hover{color:#2B2B2B}.bar2 a.sec.on{color:#2B2B2B;border-bottom-color:#1FAE98}
.staffbar{font-size:13px;font-weight:600;color:#5B6363}
.upbtn{display:flex;align-items:center;gap:8px;min-height:40px;padding:0 16px;border-radius:999px;background:#137A69;color:#FFFFFF;font-weight:600;font-size:14px;transition:background .15s}.menu[open] .upbtn,.upbtn:hover{background:#0F5F52}
.upbtn svg{transition:transform .2s}.menu[open] .upbtn svg{transform:rotate(180deg)}
.btn.sm{min-height:40px;padding:0 16px;font-size:13px}
.modes{flex:none;display:inline-flex;background:#ECF2F1;border:1px solid #D5DEDC;border-radius:999px;padding:3px}
.modes a{display:flex;align-items:center;justify-content:center;min-height:34px;padding:0 18px;border-radius:999px;font-size:13px;font-weight:700;color:#5B6363;text-decoration:none;white-space:nowrap;transition:background .15s,color .15s}
.modes a:hover{color:#2B2B2B}.modes a.on{background:#1FAE98;color:#0D1B1D}
.badge{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;margin-left:8px;padding:0 6px;border-radius:999px;background:#D8362A;color:#FFFFFF;font-size:12px;font-weight:700}
.bell{position:relative;flex:none;display:flex;align-items:center;justify-content:center;width:36px;height:36px;margin:0 -8px;border-radius:999px;color:#4A4A4A;transition:background .15s}.bell:hover{background:#ECF2F1;color:#2B2B2B}.bell b{position:absolute;top:-4px;right:-6px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:#D9604C;color:#FFFFFF;font-size:11px;font-weight:700;line-height:18px;text-align:center}
.menu{position:relative}.menu summary{list-style:none;cursor:pointer;border-radius:999px}.menu summary::-webkit-details-marker{display:none}
.menu .drop{position:absolute;right:0;top:calc(100% + 10px);z-index:20;min-width:232px;animation:menuIn .16s ease-out;background:#FFFFFF;border:1px solid #E3E6E6;border-radius:12px;box-shadow:0 12px 32px rgba(13,27,29,.14);padding:8px;display:flex;flex-direction:column}
.menu .drop a,.menu .drop button{display:flex;align-items:center;min-height:40px;padding:0 12px;border-radius:8px;border:0;background:none;font:600 14px 'Montserrat',Helvetica,Arial,sans-serif;color:#4A4A4A;text-decoration:none;text-align:left;width:100%;cursor:pointer}
.menu .drop a:hover,.menu .drop button:hover{background:#F6F8F8}.menu .drop small{display:block;font-weight:500;font-size:12px;line-height:17px;color:#5B6363}.menu .drop .two{display:block;padding:9px 12px}.menu .drop hr{width:100%;border:0;border-top:1px solid #E3E6E6;margin:6px 0}.small-only{display:none!important}
@keyframes menuIn{from{opacity:0;transform:translateY(-6px)}}
.menu .drop p{margin:0;padding:8px 12px;overflow-wrap:anywhere;border-bottom:1px solid #E3E6E6;font-size:13px;color:#5B6363}
.av{width:38px;height:38px;border-radius:999px;background:#ECF2F1;border:1px solid #D5DEDC;transition:border-color .15s;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:12px;color:#4A4A4A}
.pill{font-size:12px;font-weight:600;padding:4px 12px;border-radius:999px;background:#C8EDE6;color:#0A4339;white-space:nowrap}
.pill.grey{background:#F6F8F8;color:#5B6363;border:1px solid #E3E6E6}
.pill.info{background:#E3F0F8;color:#1F5F87}
.pill.warn{background:#FBEFD9;color:#7A4B00}
.pill.bad{background:#FBE3E1;color:#8A1F17}
.linkbtn{font-family:inherit;font-size:12px;font-weight:600;color:#5B6363;background:none;border:0;cursor:pointer;text-decoration:underline;text-underline-offset:4px;padding:0 4px;min-height:36px}
.menu summary:hover .av,.menu[open] .av{border-color:#137A69}
main{min-height:calc(100vh - 120px);width:100%;max-width:1280px;margin:0 auto;padding:36px 24px;display:flex;flex-direction:column;gap:28px;flex:1}
h1{margin:0;font-size:32px;line-height:40px;font-weight:700;color:#4A4A4A}
h2{margin:0;font-size:20px;line-height:28px;font-weight:700;color:#4A4A4A}
p.lead{margin:0;font-size:16px;line-height:26px;color:#5B6363}
.muted{color:#5B6363;font-size:14px}
.card{background:#FFFFFF;border:1px solid #E3E6E6;border-radius:12px;padding:24px}
.soft{background:#F6F8F8;border:1px solid #E3E6E6;border-radius:12px;padding:24px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}
.item{display:flex;flex-direction:column;gap:10px}
.item .t{font-weight:700;font-size:16px;color:#4A4A4A;text-decoration:none}
.meta{display:flex;flex-wrap:wrap;gap:6px}
.btn{display:inline-flex;align-items:center;justify-content:center;font-family:inherit;font-weight:600;font-size:14px;border-radius:8px;cursor:pointer;padding:0 22px;min-height:44px;background:#1FAE98;color:#0D1B1D;border:0;text-decoration:none}
.btn:hover{background:#137A69;color:#FFFFFF}
.btn.dark{background:#137A69;color:#FFFFFF}.btn.dark:hover{background:#0F5F52}
.btn.ghost{background:#FFFFFF;color:#4A4A4A;border:1.5px solid #4A4A4A}
.btn.ghost:hover{background:#F6F8F8;color:#2B2B2B}
.btn[disabled]{opacity:.5;cursor:not-allowed}
form.stack{display:flex;flex-direction:column;gap:16px;max-width:640px}
.row{display:flex;flex-wrap:wrap;gap:16px}.row>*{flex:1 1 160px}
label{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:600;color:#4A4A4A}
input,select,textarea{font-family:inherit;font-size:14px;padding:10px 12px;border:1px solid #E3E6E6;border-radius:8px;background:#FFFFFF;color:#2B2B2B;min-height:44px;width:100%}
input:focus,select:focus,textarea:focus{outline:2px solid #1FAE98;outline-offset:1px}
.search{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end}
.search>label{flex:1 1 140px}.search>label.q{flex:3 1 260px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5B6363;padding:10px 12px;border-bottom:1px solid #E3E6E6}
td{padding:12px;border-bottom:1px solid #E3E6E6;vertical-align:top}
.scroll{overflow-x:auto}
.notice{border-radius:12px;padding:16px 20px;font-size:14px;line-height:22px}
.notice.ok{background:#ECF2F1;border:1px solid #C8EDE6;color:#0A4339}
.notice.err{background:#FBE3E1;border:1px solid #F3C4BF;color:#8A1F17}
.notice.info{background:#E3F0F8;border:1px solid #C3DDEE;color:#1F5F87}
.tabs{display:flex;gap:8px;flex-wrap:wrap}
.tabs a{padding:8px 16px;border-radius:999px;border:1px solid #E3E6E6;text-decoration:none;color:#4A4A4A;font-weight:600;font-size:14px}
.courses[hidden]{display:none}
.tabs a.on{background:#1FAE98;border-color:#1FAE98;color:#0D1B1D}
code{font-size:12px;background:#F6F8F8;border:1px solid #E3E6E6;border-radius:4px;padding:1px 4px;word-break:break-all}
footer{margin-top:48px;background-color:#0D1B1D;background-image:radial-gradient(#1F3A3E 1.2px,transparent 1.2px);background-size:28px 28px;color:#ECF2F1}
footer .in{max-width:1280px;margin:0 auto;padding:36px 24px 20px;display:flex;flex-wrap:wrap;gap:40px;justify-content:space-between}
footer a{color:#ECF2F1;text-decoration:none}footer a:hover{color:#C8EDE6}
footer .col{display:flex;flex-direction:column;gap:12px;font-size:14px}
footer .h{font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#B7C7C5}
footer .bar{border-top:1px solid #1F3A3E}
footer .bar div{max-width:1280px;margin:0 auto;padding:14px 24px;display:flex;flex-wrap:wrap;gap:8px 24px;justify-content:space-between;font-size:12px;line-height:18px;color:#B7C7C5}
summary:focus-visible,a:focus-visible,button:focus-visible{outline:2px solid #137A69;outline-offset:2px}
.hero{display:flex;flex-direction:column;gap:12px}
.find{position:relative;display:flex;gap:12px;max-width:760px}.find input{min-height:52px;font-size:16px;border-color:#B9C6C3}.find .btn{min-height:52px}
.hits{position:absolute;z-index:10;top:58px;left:0;right:0;background:#FFFFFF;border:1px solid #E3E6E6;border-radius:12px;box-shadow:0 12px 32px rgba(13,27,29,.14);padding:6px;max-height:420px;overflow:auto}
.hits a{display:grid;grid-template-columns:84px 1fr auto;gap:12px;align-items:center;min-height:44px;padding:4px 12px;border-radius:8px;text-decoration:none;color:#4A4A4A;font-size:14px}
.hits a:hover,.hits a.at{background:#ECF2F1}.hits small{color:#5B6363}
.block{display:flex;flex-direction:column;gap:14px}
.courses{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px}
.course{display:flex;flex-direction:column;gap:4px;padding:16px;border:1px solid #E3E6E6;border-radius:12px;background:#FFFFFF;text-decoration:none;color:#4A4A4A;font-size:14px;line-height:20px;transition:border-color .15s,transform .15s}
.course b{color:#137A69;letter-spacing:.03em}.course small{margin-top:auto;padding-top:6px;color:#5B6363;font-weight:600}
.course:hover{border-color:#1FAE98;transform:translateY(-2px);color:#2B2B2B}.course.empty{background:#F6F8F8}.course.empty small{font-weight:400}
.folderhead{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-end;justify-content:space-between}.folderhead h1 span{font-weight:500;color:#5B6363}.acts{display:flex;flex-wrap:wrap;gap:10px}
.year>summary{display:flex;align-items:baseline;gap:12px;cursor:pointer;padding:8px 0;border-bottom:1px solid #E3E6E6}.year>summary small{color:#5B6363}
.mods{margin:0;padding-left:22px;display:flex;flex-direction:column;gap:8px}.mods summary{cursor:pointer;font-weight:600;color:#4A4A4A}.suggest{margin:8px 0}.mods p{margin:2px 0 0;font-size:14px;line-height:22px;color:#5B6363}.year h3{font-size:16px;margin:12px 0 0}.links{margin:0;padding-left:20px;line-height:30px}.links form{display:inline}.links small{color:#5B6363}.suggest summary{cursor:pointer;font-weight:600;color:#137A69}.suggest form{max-width:560px;padding-top:12px}#sylpages{display:flex;flex-direction:column;align-items:center;gap:16px;max-height:80vh;overflow:auto;background:#ECF2F1;padding:16px;border-radius:12px}#sylpages[hidden]{display:none}#sylpages .pg{flex:none;width:min(100%,760px);aspect-ratio:595/842;background:#FFFFFF}#sylpages canvas{width:100%;height:auto;display:block}
.files{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:20px;padding-top:14px}
.file{display:flex;flex-direction:column;gap:10px;text-decoration:none;color:#4A4A4A}
.sheet{display:flex;align-items:center;justify-content:center;aspect-ratio:595/842;border:1px solid #E3E6E6;border-radius:6px;background:#F6F8F8;overflow:hidden;box-shadow:0 1px 4px rgba(13,27,29,.08);transition:box-shadow .15s,transform .15s}
.sheet img{width:100%;height:100%;object-fit:cover;object-position:top}.sheet b{color:#5B6363;font-size:20px}
.file:hover .sheet{box-shadow:0 8px 20px rgba(13,27,29,.16);transform:translateY(-3px)}
.cap{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:18px}.cap b{color:#137A69}.cap span{overflow-wrap:anywhere}.cap small{color:#5B6363}
main.wide{max-width:none;padding-top:20px;padding-bottom:20px;gap:16px}
.course .badge{float:right}.cap .hint{color:#8A1F17}
.btn.red{background:#D8362A;color:#FFFFFF}.btn.red:hover{background:#A82A20}
.pickable{position:relative}.tickbox{position:absolute;z-index:2;top:0;left:0;width:48px;height:48px;align-items:center;justify-content:center;cursor:pointer}
.tickbox input{width:22px;height:22px;min-height:0;accent-color:#137A69;cursor:pointer}.pickable:has(input:checked) .sheet{outline:3px solid #1FAE98;outline-offset:2px}
.twin{position:fixed;right:24px;bottom:24px;z-index:15;display:flex;align-items:center;gap:8px;min-height:48px;padding:0 20px;border-radius:999px;background:#0D1B1D;color:#FFFFFF;font-weight:600;font-size:14px;text-decoration:none;box-shadow:0 8px 24px rgba(13,27,29,.3)}
.twin:hover{background:#137A69;color:#FFFFFF}.twin b{background:#1FAE98;color:#0D1B1D;border-radius:999px;padding:2px 9px;font-size:12px}
.code{display:grid;grid-template-columns:84px minmax(0,1fr) auto auto;gap:4px 16px;align-items:center;min-height:44px;padding:4px 12px;border-bottom:1px solid #E3E6E6;font-size:14px;line-height:20px}
.code b{color:#137A69}.code small{color:#5B6363}.code a{min-width:76px;text-align:right}.code[hidden],.codes[hidden]{display:none}
/* phone: the bar and the menu of Crispr One, the main places at the bottom */
.mbtn,.bb,.drawer{display:none}
@media (max-width:720px){.bar1>div{padding:0 12px 0 16px;gap:8px}.mbtn{display:flex;width:44px;height:44px;margin-left:-8px;align-items:center;justify-content:center;color:#4A4A4A;flex:none}.nav>a.link,.nav .ups{display:none}.bar2{display:none}
.bb{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:30;height:60px;background:#FFFFFF;border-top:1px solid #E3E6E6;padding-bottom:env(safe-area-inset-bottom)}.bb a{flex:1;min-width:44px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:11px;font-weight:600;color:#5B6363;text-decoration:none}.bb a.on{color:#0A4339;box-shadow:inset 0 3px 0 #1FAE98}.bb .plus span{display:flex;align-items:center;justify-content:center;width:40px;height:28px;border-radius:999px;background:#1FAE98;color:#0D1B1D}
footer{padding-bottom:calc(60px + env(safe-area-inset-bottom))}.twin{bottom:76px!important}
.drawer:target{display:block;position:fixed;inset:0;z-index:50}.drawer .ov{position:absolute;inset:0;background:rgba(13,27,29,.45)}.drawer .sheetm{position:absolute;top:0;bottom:0;left:0;width:min(84vw,320px);background:#FFFFFF;overflow-y:auto;padding:16px 12px 24px;display:flex;flex-direction:column;gap:4px}.drawer h3{margin:12px 12px 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#5B6363}.drawer .sheetm a,.drawer .sheetm button{display:flex;align-items:center;min-height:48px;padding:0 12px;border-radius:8px;color:#2B2B2B;text-decoration:none;font:600 15px 'Montserrat',Helvetica,Arial,sans-serif;background:none;border:0;width:100%;text-align:left;cursor:pointer}.drawer .sheetm a:hover{background:#F6F8F8}.drawer .close{align-self:flex-end;width:44px!important;justify-content:center;padding:0!important}}
@media (max-width:720px){.code{grid-template-columns:76px minmax(0,1fr)}.code a{text-align:left;min-width:0}.code a:first-of-type{grid-column:2}.code a:last-of-type{grid-column:2}
.twin{right:16px;bottom:16px}.find{gap:8px}.find .btn{padding:0 16px}.tabs{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;margin:0 -16px;padding:2px 16px}.tabs a{flex:none}.files{grid-template-columns:repeat(auto-fill,minmax(140px,1fr))}main{padding:24px 16px}footer .col a{padding:2px 0}h1{font-size:26px;line-height:32px}footer .in,footer .bar div{padding-left:16px;padding-right:16px}}
@keyframes pageIn{from{opacity:0}}
main{animation:pageIn .2s ease-out}.swapped main{animation:none}
/* shown only when an answer takes longer than a moment */
#wait{position:fixed;top:0;left:0;right:0;height:3px;z-index:99;background:#1FAE98;transform-origin:left;transform:scaleX(0);opacity:0}#wait.on{opacity:1;transform:scaleX(.85);transition:transform 4s cubic-bezier(.1,.7,.2,1)}
.play{border:0;border-radius:999px;background:#ECF2F1;color:#137A69;font:600 12px 'Montserrat',Helvetica,Arial,sans-serif;padding:0 12px;min-height:28px;cursor:pointer}.play:hover{background:#137A69;color:#FFFFFF}
.film{width:min(1000px,calc(100vw - 32px));padding:0;border:0;border-radius:16px;overflow:hidden;background:#0D1B1D;color:#FFFFFF}.film::backdrop{background:rgba(13,27,29,.7)}.film div{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 12px 10px 20px;font-weight:600;font-size:14px}.film button{width:40px;height:40px;border:0;border-radius:999px;background:#1F3A3E;color:#FFFFFF;font-size:20px;cursor:pointer}.film iframe,.film video{display:block;width:100%;aspect-ratio:16/9;border:0;background:#000}
#viewer{border:1px solid #E3E6E6;border-radius:14px;overflow:hidden;background:#ECF2F1;display:flex;flex-direction:column;height:min(1100px,calc(100vh - 110px));min-height:420px}#viewer>p{margin:auto;padding:24px;text-align:center}#viewer:fullscreen{height:100vh;border-radius:0;border:0}
.vbar{display:flex;align-items:center;gap:6px;padding:8px 12px;background:#FFFFFF;border-bottom:1px solid #E3E6E6;font-size:13px;font-weight:600;color:#4A4A4A}.vbar .gap{flex:1}.vbar button{min-width:38px;height:36px;padding:0 10px;border:1px solid #D5DEDC;border-radius:8px;background:#FFFFFF;color:#4A4A4A;font:600 13px 'Montserrat',Helvetica,Arial,sans-serif;cursor:pointer}.vbar button:hover{background:#ECF2F1}.vbar input{width:56px;min-height:36px;padding:4px 6px;text-align:center;font-weight:600}
.vbody{flex:1;overflow:auto;padding:18px;display:flex;flex-direction:column;align-items:safe center;gap:16px;overscroll-behavior:contain;outline:0}.vbody .sheetp{flex:none;background:#FFFFFF;box-shadow:0 2px 14px rgba(13,27,29,.18);border-radius:3px;overflow:hidden}.vbody canvas{display:block;width:100%;height:100%}.vbody img{display:block;flex:none;max-width:none;box-shadow:0 2px 14px rgba(13,27,29,.18)}.vbody .office{flex:none;width:100%;max-width:1000px}
.docs{display:flex;flex-wrap:wrap;align-items:center;gap:8px 20px;font-size:14px;color:#5B6363}.docs a{font-weight:600}
.doc{display:grid;grid-template-columns:200px minmax(0,1fr);gap:40px;align-items:start}.doc>nav{position:sticky;top:140px;display:flex;flex-direction:column;gap:2px;font-size:14px}.doc>nav a{padding:8px 10px;border-radius:8px;color:#5B6363;text-decoration:none;font-weight:600}.doc>nav a:hover{background:#F6F8F8;color:#2B2B2B}
.doc section{display:flex;flex-direction:column;gap:12px;padding-bottom:28px;scroll-margin-top:140px}.doc h2{font-size:22px;line-height:30px}.doc h3{margin:6px 0 0;font-size:16px}.doc p,.doc li{margin:0;font-size:15px;line-height:25px;color:#4A4A4A}.doc ul,.doc ol{margin:0;padding-left:22px;display:flex;flex-direction:column;gap:6px}.pic{margin:0}.pic>div{border-radius:12px;overflow-x:auto}.pic.thin>div{border:1px solid #C9CFCF}.pic svg{display:block;width:100%;height:auto}
@media (max-width:860px){.doc{grid-template-columns:minmax(0,1fr);gap:16px}.doc>nav{position:static;flex-direction:row;overflow-x:auto;scrollbar-width:none}.doc>nav a{flex:none;border:1px solid #E3E6E6}.pic svg{min-width:900px}}
#viewer .under{width:100%;height:100%;object-fit:cover;object-position:top;box-shadow:none}
#viewer .first{display:block;width:min(900px,calc(100% - 36px));margin:18px auto;box-shadow:0 2px 14px rgba(13,27,29,.18);background:#FFFFFF}
@media (prefers-reduced-motion: reduce){main{animation:none}.course,.sheet,.nav>a.link,.modes a{transition:none}.menu .drop,#wait{animation:none;transition:none}}
`;

/** The same bell as on Crispr One's pages. */
function bell(u: PageUser): Raw {
  const label = u.unread ? `Inbox, ${u.unread} unread` : 'Inbox';
  return html`<a class="bell" href="${u.inbox}" aria-label="${label}" title="${label}"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>${u.unread ? html`<b>${u.unread > 99 ? '99+' : u.unread}</b>` : ''}</a>`;
}

function initials(name: string): string {
  return name.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';
}

export function page(opts: { title: string; user?: PageUser; mode?: 'pyq' | 'material'; wide?: boolean; active?: string; homeUrl: string; staffUrl?: string; repoUrl?: string; notice?: string; body: Raw }): string {
  const u = opts.user;
  const role = u ? (u.roles.find((r) => r !== 'student') ?? u.roles[0] ?? 'member') : '';
  const side = (m: 'pyq' | 'material', name: string) => html`<a href="/${m}" data-side="${m}" class="${opts.mode === m ? 'on' : ''}" ${opts.active === m ? raw('aria-current="page"') : ''}>${name}</a>`;
  const now = (key: string) => (opts.active === key ? raw('aria-current="page"') : '');
  const link = (href: string, name: string, key: string, out = false) => html`<a class="link ${opts.active === key ? 'on' : ''} ${out ? 'out' : ''}" href="${href}" ${now(key)}>${name}</a>`;
  const sec = (href: string, name: string, key: string) => html`<a class="sec ${opts.active === key ? 'on' : ''}" href="${href}" ${now(key)}>${name}</a>`;
  const home = (path: string) => new URL(path, opts.homeUrl).toString();
  const icon = (d: string) => raw(`<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`);
  const low = (href: string, name: string, key: string, d: string) => html`<a href="${href}" class="${opts.active === key ? 'on' : ''}" ${key === 'pyq' || key === 'material' ? raw(`data-side="${key}"`) : ''} ${now(key)}>${icon(d)}${name}</a>`;
  // Review pages belong to the moderator portal: they carry its name and none of the Library's menus.
  const staff = opts.active === 'moderate';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)} · ${staff ? 'Moderator portal' : 'Library'}</title><link rel="icon" href="/assets/logo-on-light.png"><style>${CSS}</style><script src="${asset('app.js')}" id="app" defer></script><script src="${asset('upload.js')}" type="module"></script><script src="${asset('material.js')}" type="module"></script></head><body><div class="shell">${opts.notice ? `<p class="band" role="note">${esc(opts.notice)}</p>` : ''}
<header class="top">${html`<div class="bar1"><div>
  ${staff ? '' : html`<a class="mbtn" href="#menu" aria-label="Open the menu">${icon('<path d="M4 7h16M4 12h16M4 17h16"/>')}</a>`}
  <a class="brand" href="${staff ? opts.staffUrl ?? '/moderate' : '/'}"><img src="/assets/logo-on-light.png" alt="">${staff ? 'Moderator portal' : 'Library'}</a>
  <nav class="nav" aria-label="Main">${staff ? html`<a class="link on" href="/moderate" aria-current="page">Library requests</a><a class="link out" href="/">Library</a>` : html`${link(opts.homeUrl, 'Crispr One', 'home', true)}${link('/docs', 'Docs', 'docs')}${link(home('/help'), 'Help', 'help')}`}<span class="gap"></span>
    <div class="right">${u ? html`${staff ? '' : html`<details class="menu ups"><summary><span class="upbtn">Upload <svg width="10" height="7" viewBox="0 0 10 7" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span></summary><div class="drop">
      <a class="two" href="/upload?side=pyq">Question paper (PYQ)<small>PDF or photographs of the paper</small></a><a class="two" href="/upload?side=material">Course material<small>Notes, slides, assignments, lab files</small></a></div></details>`}
    ${bell(u)}<details class="menu"><summary aria-label="Account menu"><span class="av" aria-hidden="true">${initials(u.name)}</span></summary><div class="drop">
      <p><b>${u.name}</b><br>${role}</p>${staff ? '' : html`<a href="/my">My uploads</a>`}<a href="${home('/account')}">Account</a>
      <form method="post" action="/logout" style="margin:0"><input type="hidden" name="csrf" value="${u.csrf}"><button type="submit">Sign out</button></form></div></details>`
      : html`<a class="btn dark sm" href="/login">Sign in</a>`}</div>
  </nav></div></div>${staff ? '' : html`<div class="bar2"><div><nav class="modes" aria-label="Section">${side('material', 'Course material')}${side('pyq', 'PYQs')}</nav><nav class="secs" aria-label="Tools" style="display:flex;gap:28px">${sec('/codes', 'Course codes', 'codes')}${sec('/gpa', 'GPA calculator', 'gpa')}${u ? sec('/my', 'My uploads', 'my') : ''}</nav></div></div>`}`.s}
</header>
${staff ? '' : html`<div class="drawer" id="menu" role="dialog" aria-label="Menu"><a class="ov" href="#" aria-label="Close the menu" tabindex="-1"></a><div class="sheetm"><a class="close" href="#" aria-label="Close the menu">${icon('<path d="M6 6l12 12M18 6L6 18"/>')}</a><h3>Library</h3><a href="/codes">Course codes</a><a href="/gpa">GPA calculator</a>${u ? html`<a href="/my">My uploads</a>` : ''}<h3>More</h3><a class="out" href="${opts.homeUrl}">Crispr One</a><a href="/docs">Documentation</a><a href="${home('/help')}">Help</a>${opts.repoUrl ? html`<a href="${opts.repoUrl}" rel="noopener">★ Star the repository</a>` : ''}${u ? html`<form method="post" action="/logout" style="margin:0"><input type="hidden" name="csrf" value="${u.csrf}"><button type="submit">Sign out</button></form>` : ''}</div></div>
<nav class="bb" aria-label="Main">${low('/material', 'Material', 'material', '<path d="M5 4h10a4 4 0 0 1 4 4v12H9a4 4 0 0 1-4-4zM5 16a4 4 0 0 1 4-4h10"/>')}${low('/pyq', 'PYQs', 'pyq', '<path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6"/>')}${u ? html`<a class="plus" href="/upload?side=${opts.mode ?? 'pyq'}"><span>${icon('<path d="M12 5v14M5 12h14"/>')}</span>Upload</a>` : ''}${low('/gpa', 'GPA', 'gpa', '<path d="M5 3h14v18H5zM8 7h8M8 12h2M14 12h2M8 16h2M14 16h2"/>')}${u ? low('/my', 'My uploads', 'my', '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>') : low('/codes', 'Codes', 'codes', '<path d="M5 6h14M5 12h14M5 18h9"/>')}</nav>`.s}
<div id="wait" aria-hidden="true"></div>
<main tabindex="-1" style="outline:0"${opts.wide ? ' class="wide"' : ''}>${opts.body.s}</main>
<footer>
  <div class="in">
    <div style="flex:1 1 280px;max-width:420px;display:flex;flex-direction:column;gap:14px">
      <div class="brand" style="color:#ECF2F1"><img src="/assets/logo-on-dark.png" alt="">${staff ? 'Moderator portal' : 'Library'}</div>
      <p style="margin:0;font-size:14px;line-height:22px;color:#B7C7C5">Question papers and course material shared by students and teachers. Every file is scanned for viruses and reviewed before publication.</p>
      <span style="font-size:13px;color:#B7C7C5">Created by Ashmit Garg</span>
    </div>
    <nav aria-label="Footer" style="display:flex;flex-wrap:wrap;gap:28px 48px">
      <div class="col"><div class="h">Library</div><a href="/material">Course material</a><a href="/pyq">PYQs</a><a href="/codes">Course codes</a><a href="/gpa">GPA calculator</a><a href="/my">My uploads</a></div>
      <div class="col"><div class="h">Support</div><a href="/docs">Documentation</a><a href="${esc(home('/help'))}">Get help</a><a href="${esc(opts.homeUrl)}">Crispr One</a>${opts.repoUrl ? `<a href="${esc(opts.repoUrl)}" rel="noopener">★ Star the repository</a>` : ''}</div>
    </nav>
  </div>
  <div class="bar"><div><span>CRISPR · Central Research Initiative and Student Public Relations</span><span>Sign-in is checked on our servers, never in your browser.</span></div></div>
</footer>
</div></body></html>`;
}

export const TYPE_LABEL: Record<string, string> = { pyq: 'Past paper', notes: 'Student notes', slides: 'Teachers’ material', assignment: 'Assignment or practice', lab: 'Lab', book: 'Book', other: 'Other' };
export const EXAM_LABEL: Record<string, string> = {
  sessional_1: 'Sessional 1', sessional_2: 'Sessional 2', mid_sem: 'Mid sem', end_sem: 'End sem', end_sem_reexam: 'End sem re-exam', other: 'Other exam',
};
export const STATUS_PILL: Record<string, [string, string]> = {
  uploaded: ['Received, checking', 'info'],
  prepared: ['In review', 'info'],
  approved: ['Published', ''],
  rejected: ['Rejected', 'bad'],
  effort: ['Good effort', 'warn'],
  replaced: ['Published, later replaced by a clearer copy', 'grey'],
  failed: ['Failed checks', 'bad'],
};

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

export function fmtDate(d: Date | null | undefined): string {
  return d ? d.toISOString().slice(0, 10) : '';
}

/** upload.failed reasons (workers) in the uploader's words */
export const FAILURE_TEXT: Record<string, string> = {
  blank_file: 'Every page is empty.',
  bad_language: 'The document contains language we do not publish.',
  virus_detected: 'The virus scanner flagged this file.',
  type_mismatch: 'The file is not the type it claims to be.',
  unsupported_type: 'This type of file is not accepted.',
  corrupt_file: 'The file is damaged and cannot be opened.',
  encrypted_file: 'The file is password protected. Remove the password and upload it again.',
  too_many_pages: 'The document has too many pages.',
  unsafe_content: 'The file contains something that is not allowed, for example macros.',
  size_mismatch: 'The upload was incomplete. Please try again.',
};
