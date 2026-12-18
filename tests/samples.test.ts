import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toCsv } from '../src/index.js';
import { filesWithExt, readCsv, tmpDir } from './helpers.js';

const samples = readdirSync('samples');

describe('samples', () => {
  it.each(samples)('%s generates every table', (name) => {
    const d = tmpDir();
    const result = toCsv(join('samples', name, `${name}.yaml`), d);
    const files = filesWithExt(d, '.csv');
    expect(files.length).toBeGreaterThanOrEqual(Object.keys(result).length);
    for (const f of files) expect(readCsv(f).header.length).toBeGreaterThan(0);
  }, 120_000);
});
