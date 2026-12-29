import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const { Cuts } = (await import(new URL('../public/assets/cuts.js', import.meta.url).href)) as { Cuts: new (n: number, starts?: number[]) => any };
const { takenAt, inOrder, pdfOf } = (await import(new URL('../public/assets/photos.js', import.meta.url).href)) as { takenAt(b: ArrayBuffer): string; inOrder(p: { name: string; time: string }[]): { name: string }[]; pdfOf(i: { bytes: Uint8Array; w: number; h: number }[]): Blob };

describe('cutting a bundle', () => {
  it('cuts, joins and moves pages between neighbours', () => {
    const c = new Cuts(6, [1, 3, 5]);
    expect(c.parts).toEqual([[1, 2], [3, 4], [5, 6]]);
    c.right(0); expect(c.parts).toEqual([[1], [2, 3, 4], [5, 6]]);
    c.left(0); c.left(1); expect(c.parts).toEqual([[1, 2], [3, 4, 5], [6]]);
    c.left(1); expect(c.parts).toEqual([[1, 2], [3, 4, 5, 6]]);      // an empty paper disappears
    c.cutBefore(5); expect(c.parts).toEqual([[1, 2], [3, 4], [5, 6]]);
    c.cutBefore(3); expect(c.parts).toEqual([[1, 2], [3, 4], [5, 6]]); // already the first page
    c.join(1); expect(c.parts).toEqual([[1, 2], [3, 4, 5, 6]]);
  });
  it('steps, drags, removes and puts back without losing a page', () => {
    const c = new Cuts(5, [1, 4]);
    c.step(3, 1); expect(c.parts).toEqual([[1, 2], [3, 4, 5]]);
    c.step(3, -1); c.step(3, -1); expect(c.parts).toEqual([[1, 3, 2], [4, 5]]);
    c.step(1, -1); expect(c.parts[0]).toEqual([1, 3, 2]);
    c.put(5, 1, false); expect(c.parts).toEqual([[5, 1, 3, 2], [4]]);
    c.put(4, 2, true); expect(c.parts).toEqual([[5, 1, 3, 2, 4]]);
    c.remove(3); c.remove(1); expect([c.parts, c.removed]).toEqual([[[5, 2, 4]], [1, 3]]);
    c.restore(3); c.restore(1); expect([c.parts, c.removed]).toEqual([[[1, 5, 2, 3, 4]], []]);
    for (const p of [1, 2, 3, 4, 5]) c.remove(p);
    expect(c.parts.flat()).toHaveLength(1); // the last page stays
  });
});

describe('photos', () => {
  it('sorts by the camera clock, or by the numbers in the names', () => {
    const f = (name: string, time = '') => ({ name, time });
    const names = (l: { name: string }[]) => l.map((x) => x.name);
    expect(names(inOrder([f('b.jpg', '2025:11:23 10:02:00'), f('a.jpg', '2025:11:23 10:05:00'), f('c.jpg', '2025:11:23 10:01:00')]))).toEqual(['c.jpg', 'b.jpg', 'a.jpg']);
    expect(names(inOrder([f('IMG-20261224-WA0012.jpg'), f('IMG-20261224-WA0003.jpg', '2025:11:23 10:05:00'), f('IMG-20261224-WA0010.jpg')]))).toEqual(['IMG-20261224-WA0003.jpg', 'IMG-20261224-WA0010.jpg', 'IMG-20261224-WA0012.jpg']);
    expect(names(inOrder([f('IMG_10.jpg'), f('IMG_9.jpg')]))).toEqual(['IMG_9.jpg', 'IMG_10.jpg']);
  });
  it('reads the time from a real camera header and survives nonsense', () => {
    const t = '2025:11:23 10:15:42\0';
    const b = Buffer.alloc(200); b.writeUInt16BE(0xffd8, 0); b.writeUInt16BE(0xffe1, 2); b.writeUInt16BE(150, 4); b.write('Exif\0\0', 6, 'latin1');
    const o = 12; b.write('II', o); b.writeUInt16LE(42, o + 2); b.writeUInt32LE(8, o + 4); b.writeUInt16LE(1, o + 8);
    b.writeUInt16LE(0x8769, o + 10); b.writeUInt16LE(4, o + 12); b.writeUInt32LE(1, o + 14); b.writeUInt32LE(30, o + 18);
    b.writeUInt16LE(1, o + 30); b.writeUInt16LE(0x9003, o + 32); b.writeUInt16LE(2, o + 34); b.writeUInt32LE(20, o + 36); b.writeUInt32LE(60, o + 40); b.write(t, o + 60, 'latin1');
    const buf = (x: Buffer) => x.buffer.slice(x.byteOffset, x.byteOffset + x.length) as ArrayBuffer;
    expect(takenAt(buf(b))).toBe('2025:11:23 10:15:42');
    for (const x of [Buffer.alloc(0), Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.alloc(300, 0xff), b.subarray(0, 60)]) expect(takenAt(buf(Buffer.from(x)))).toBe('');
  });
  it('writes a PDF other programs can read', async () => {
    // a real 1x1 JPEG
    const jpg = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z', 'base64');
    const f = join(mkdtempSync(join(tmpdir(), 'pdf-')), 'x.pdf');
    writeFileSync(f, Buffer.from(await pdfOf([{ bytes: jpg, w: 1, h: 1 }, { bytes: jpg, w: 1, h: 1 }]).arrayBuffer()));
    const text = execFileSync('python3', ['-c', `import re,sys;b=open(sys.argv[1],'rb').read();s=int(b.split(b'startxref')[1].split()[0]);assert b[s:s+4]==b'xref';o=[int(x) for x in re.findall(rb'(\\d{10}) 00000 n',b)];assert all(b[p:].startswith(b'%d 0 obj'%(i+1)) for i,p in enumerate(o));print(len(o))`, f]).toString();
    expect(text.trim()).toBe('8');
  });
});
