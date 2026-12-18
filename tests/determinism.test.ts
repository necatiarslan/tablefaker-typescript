import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameToCsv } from '../src/exporters/text.js';
import { TableFaker, toCsv } from '../src/index.js';
import { filesWithExt, readCsv, tmpDir, writeFile } from './helpers.js';

const usersYaml = (seed: number, extra = '') => `
version: 1
config:
  locale: en_US
  seed: ${seed}
tables:
  - table_name: users
    row_count: 20
${extra}    columns:
      - column_name: user_id
        data: row_id
        is_primary_key: true
      - column_name: email
        data: fake.unique.email()
`;

const csvOf = (cfg: string, table: string) => frameToCsv(new TableFaker().toFrames(cfg)[table]);

describe('determinism', () => {
  it('same seed, same output', () => {
    const cfg = writeFile(tmpDir(), 'det.yaml', usersYaml(42));
    expect(csvOf(cfg, 'users')).toBe(csvOf(cfg, 'users'));
  });

  it('different seeds, different output', () => {
    const d = tmpDir();
    expect(csvOf(writeFile(d, 's1.yaml', usersYaml(42)), 'users')).not.toBe(csvOf(writeFile(d, 's2.yaml', usersYaml(43)), 'users'));
  });

  it('chunked export equals single file', () => {
    const d = tmpDir();
    const single = writeFile(d, 'single.yaml', usersYaml(99));
    const chunked = writeFile(d, 'chunked.yaml', usersYaml(99, '    export_file_row_count: 5\n'));
    const singleOut = join(d, 'out_single.csv');
    toCsv(single, singleOut);
    const chunkDir = join(d, 'chunks');
    mkdirSync(chunkDir);
    toCsv(chunked, chunkDir);
    const files = filesWithExt(chunkDir, '.csv');
    expect(files.length).toBe(4);
    const combined = files.flatMap((f) => readCsv(f).rows);
    expect(combined).toEqual(readCsv(singleOut).rows);
  });

  it('fake.unique across tables and runs', () => {
    const cfg = writeFile(
      tmpDir(),
      'two.yaml',
      `
version: 1
config:
  locale: en_US
  seed: 7
tables:
  - table_name: customers
    row_count: 5
    columns:
      - column_name: customer_id
        data: row_id
        is_primary_key: true
      - column_name: email
        data: fake.unique.email()
  - table_name: orders
    row_count: 5
    columns:
      - column_name: order_id
        data: row_id
        is_primary_key: true
      - column_name: customer_email
        data: fake.unique.email()
`,
    );
    const run = () => {
      const r = new TableFaker().toRecords(cfg);
      return [...r.customers.map((x) => x.email), ...r.orders.map((x) => x.customer_email)];
    };
    const a = run();
    expect(a).toEqual(run());
    expect(new Set(a).size).toBe(a.length);
  });

  it('python random parity: seeded random.randint matches CPython', () => {
    // CPython: random.seed(1); [random.randint(1, 100) for _ in range(5)] == [18, 73, 98, 9, 33]
    const cfg = {
      version: 1,
      config: { seed: 1 },
      tables: [{ table_name: 't', row_count: 5, columns: [{ column_name: 'v', data: 'random.randint(1, 100)' }] }],
    };
    expect(new TableFaker().toRecords(cfg).t.map((r) => r.v)).toEqual([18, 73, 98, 9, 33]);
  });
});
