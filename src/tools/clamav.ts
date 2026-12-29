import { connect } from 'node:net';

/** Asks ClamAV about one file (INSTREAM). Returns the name of what was found, or undefined for clean. Throws when there is no clear answer. */
export function scan(file: Buffer, host: string, port: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const s = connect(port, host);
    let reply = '';
    s.setTimeout(300_000, () => s.destroy(new Error('the scanner did not answer in time')));
    s.on('error', reject);
    s.on('connect', () => {
      s.write('zINSTREAM\0');
      for (let i = 0; i < file.length; i += 1 << 20) {
        const part = file.subarray(i, i + (1 << 20));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(part.length);
        s.write(size); s.write(part);
      }
      s.write(Buffer.alloc(4));
    });
    s.on('data', (d) => { reply += d.toString('utf8'); });
    s.on('close', () => {
      const text = reply.replace(/\0/g, '').trim();
      if (/^stream: OK$/.test(text)) resolve(undefined);
      else if (/ FOUND$/.test(text)) resolve(text.replace(/^stream: /, '').replace(/ FOUND$/, ''));
      else reject(new Error(`scanner: ${text || 'empty answer'}`));
    });
  });
}
