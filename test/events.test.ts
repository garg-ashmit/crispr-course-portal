import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

const dir = new URL('../contracts/events/', import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));

export function eventValidator() {
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  ajv.addSchema(load('envelope.schema.json'));
  return ajv.compile(load('upload.received.schema.json'));
}

describe('upload.received schema', () => {
  it('accepts the payload shape the upload module writes', () => {
    const validate = eventValidator();
    const ok = validate({
      id: '11111111-1111-4111-8111-111111111111', type: 'upload.received', version: 1,
      occurred_at: new Date().toISOString(), producer: 'content-portal',
      data: {
        upload_id: '22222222-2222-4222-8222-222222222222', user_id: '33333333-3333-4333-8333-333333333333',
        bucket: 'quarantine', key: 'dev/content-portal/2026/x', size_bytes: 10, content_type: 'application/pdf',
      },
    });
    expect(validate.errors).toBeNull();
    expect(ok).toBe(true);
  });
});
