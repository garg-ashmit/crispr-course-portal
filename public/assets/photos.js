// Photos of a paper -> one PDF, in the visitor's browser: right order, right way up, much smaller than the camera's files, and without the place where
// they were taken. The workers then treat it like any other PDF.
const MAX_SIDE = 2400;

/** "2025:11:23 10:15:42" from the camera, or '' (WhatsApp removes it). Only the few bytes of EXIF that hold the time are read. */
export function takenAt(buf) {
  try {
    const v = new DataView(buf);
    if (v.getUint16(0) !== 0xffd8) return '';
    for (let p = 2; p + 4 < v.byteLength;) {
      const mark = v.getUint16(p);
      if (mark === 0xffe1 && v.getUint32(p + 4) === 0x45786966) {
        const t = p + 10;
        const le = v.getUint16(t) === 0x4949;
        const u16 = (o) => v.getUint16(t + o, le);
        const u32 = (o) => v.getUint32(t + o, le);
        const find = (dir, tag) => { for (let i = 0; i < u16(dir); i++) { const e = dir + 2 + i * 12; if (u16(e) === tag) return e; } return 0; };
        const read = (e) => { let s = ''; for (let i = 0; i < 19; i++) s += String.fromCharCode(v.getUint8(t + u32(e + 8) + i)); return /^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/.test(s) && !s.startsWith('0000') ? s : ''; };
        const first = u32(4);
        const sub = find(first, 0x8769);
        const orig = sub && find(u32(sub + 8), 0x9003);
        const any = find(first, 0x0132);
        return (orig && read(orig)) || (any && read(any)) || '';
      }
      if ((mark & 0xff00) !== 0xff00 || mark === 0xffda) return '';
      p += 2 + v.getUint16(p + 2);
    }
  } catch { /* damaged EXIF */ }
  return '';
}

/** By the camera's clock when every photo has one, otherwise by the numbers in the names: IMG_9 before IMG_10, WA0003 before WA0012. */
export function inOrder(photos) {
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true });
  return [...photos].sort(photos.every((x) => x.time) ? (a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : byName(a, b)) : byName);
}

/** A minimal PDF: one JPEG per page. */
export function pdfOf(images) {
  const enc = new TextEncoder();
  const out = [];
  const at = [];
  let size = 0;
  const put = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; out.push(b); size += b.length; };
  const obj = (n, head, body) => { at[n] = size; put(`${n} 0 obj\n${head}\n`); if (body) { put('stream\n'); put(body); put('\nendstream\n'); } put('endobj\n'); };
  put('%PDF-1.4\n');
  obj(1, '<</Type/Catalog/Pages 2 0 R>>');
  obj(2, `<</Type/Pages/Count ${images.length}/Kids[${images.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}]>>`);
  images.forEach(({ bytes, w, h }, i) => {
    const n = 3 + i * 3;
    const [pw, ph] = [595, Math.round((595 * h) / w)];
    const draw = enc.encode(`q ${pw} 0 0 ${ph} 0 0 cm /I Do Q`);
    obj(n, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pw} ${ph}]/Contents ${n + 1} 0 R/Resources<</XObject<</I ${n + 2} 0 R>>>>>>`);
    obj(n + 1, `<</Length ${draw.length}>>`, draw);
    obj(n + 2, `<</Type/XObject/Subtype/Image/Width ${w}/Height ${h}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${bytes.length}>>`, bytes);
  });
  const start = size;
  put(`xref\n0 ${at.length}\n0000000000 65535 f \n${at.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${at.length}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF\n`);
  return new Blob(out, { type: 'application/pdf' });
}

export async function photosToPdf(files, progress) {
  const list = inOrder(await Promise.all(files.map(async (file) => ({ file, name: file.name, time: takenAt(await file.slice(0, 131072).arrayBuffer()) }))));
  const images = [];
  for (const [i, { file }] of list.entries()) {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => { throw new Error(`${file.name} cannot be opened as a photo.`); });
    const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);     // transparent screenshots
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.82));
    images.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height });
    progress?.((i + 1) / list.length);
  }
  return pdfOf(images);
}
