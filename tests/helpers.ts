import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCsv } from '../src/config.js';
import { PyFaker } from '../src/faker/pyFaker.js';

export function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'tablefaker-test-'));
}

export function writeFile(dir: string, name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content, 'utf-8');
  return p;
}

export function filesWithExt(dir: string, ext: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(ext))
    .sort()
    .map((f) => join(dir, f));
}

/** Read a CSV file into header + rows (strings). */
export function readCsv(path: string): { header: string[]; rows: string[][] } {
  const all = parseCsv(readFileSync(path, 'utf-8')).filter((r) => r.length > 1 || r[0] !== '');
  return { header: all[0] ?? [], rows: all.slice(1) };
}

const fake = new PyFaker();
/** Custom function used by the Python tests (`get_level`). */
export function get_level(): string {
  return `level ${(fake.__getattr__("random_int") as (a: number, b: number) => number)(1, 5)}`;
}
