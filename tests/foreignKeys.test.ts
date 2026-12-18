import { describe, expect, it } from 'vitest';
import { TableFaker } from '../src/index.js';
import { tmpDir, writeFile } from './helpers.js';
import { frameToCsv } from '../src/exporters/text.js';

const run = (cfg: unknown) => new TableFaker().toRecords(cfg as string);
const mapOf = (rows: Record<string, unknown>[], k: string, v: string) => new Map(rows.map((r) => [r[k], r[v]]));

describe('copy_from_fk', () => {
  it('copies parent attributes', () => {
    const cfg = writeFile(
      tmpDir(),
      'cfg.yaml',
      `
version: 1
config:
  locale: en_US
tables:
  - table_name: customers
    row_count: 3
    columns:
      - column_name: customer_id
        data: row_id
        is_primary_key: true
      - column_name: email
        data: fake.email()
  - table_name: orders
    row_count: 10
    columns:
      - column_name: order_id
        data: row_id
        is_primary_key: true
      - column_name: customer_id
        data: foreign_key("customers","customer_id")
      - column_name: customer_email
        data: copy_from_fk("customers","customer_id","email")
`,
    );
    const dfs = run(cfg);
    const m = mapOf(dfs.customers, 'customer_id', 'email');
    for (const r of dfs.orders) expect(r.customer_email).toBe(m.get(r.customer_id));
  });

  it('errors when the parent table is not generated yet', () => {
    const cfg = writeFile(
      tmpDir(),
      'bad.yaml',
      `
version: 1
config:
  locale: en_US
tables:
  - table_name: orders
    row_count: 3
    columns:
      - column_name: order_id
        data: row_id
        is_primary_key: true
      - column_name: customer_id
        data: foreign_key("customers","customer_id")
  - table_name: customers
    row_count: 2
    columns:
      - column_name: customer_id
        data: row_id
        is_primary_key: true
`,
    );
    expect(() => run(cfg)).toThrow(/Table customers not found|primary key/);
  });

  it('copies from multiple parents', () => {
    const cfg = writeFile(
      tmpDir(),
      'multi.yaml',
      `
version: 1
config:
  locale: en_US
tables:
  - table_name: customers
    row_count: 2
    columns:
      - column_name: customer_id
        data: row_id
        is_primary_key: true
      - column_name: email
        data: fake.email()
  - table_name: vendors
    row_count: 2
    columns:
      - column_name: vendor_id
        data: row_id
        is_primary_key: true
      - column_name: vendor_name
        data: fake.company()
  - table_name: transactions
    row_count: 6
    columns:
      - column_name: txn_id
        data: row_id
        is_primary_key: true
      - column_name: customer_id
        data: foreign_key("customers","customer_id")
      - column_name: vendor_id
        data: foreign_key("vendors","vendor_id")
      - column_name: customer_email
        data: copy_from_fk("customers","customer_id","email")
      - column_name: vendor_name
        data: copy_from_fk("vendors","vendor_id","vendor_name")
`,
    );
    const dfs = run(cfg);
    const cm = mapOf(dfs.customers, 'customer_id', 'email');
    const vm = mapOf(dfs.vendors, 'vendor_id', 'vendor_name');
    for (const r of dfs.transactions) {
      expect(r.customer_email).toBe(cm.get(r.customer_id));
      expect(r.vendor_name).toBe(vm.get(r.vendor_id));
    }
  });

  it('infer_entity_attrs_by_name resolves "auto" to copy_from_fk', () => {
    const cfg = writeFile(
      tmpDir(),
      'infer.yaml',
      `
version: 1
config:
  locale: en_US
  infer_entity_attrs_by_name: true
tables:
  - table_name: customers
    row_count: 2
    columns:
      - column_name: customer_id
        data: row_id
        is_primary_key: true
      - column_name: email
        data: fake.email()
  - table_name: orders
    row_count: 4
    columns:
      - column_name: order_id
        data: row_id
        is_primary_key: true
      - column_name: customer_id
        data: foreign_key("customers","customer_id")
      - column_name: customer_email
        data: auto
`,
    );
    const dfs = run(cfg);
    const m = mapOf(dfs.customers, 'customer_id', 'email');
    for (const r of dfs.orders) expect(r.customer_email).toBe(m.get(r.customer_id));
  });

  it('copy_from_fk.yaml fixture', () => {
    expect(() => run('tests/test_yaml_configs/copy_from_fk.yaml')).not.toThrow();
  });
});

describe('two-phase evaluation', () => {
  it('copy_from_fk before foreign_key still resolves', () => {
    const dfs = run('tests/test_yaml_configs/two_phase_good.yaml');
    const m = mapOf(dfs.customers, 'customer_id', 'email');
    for (const r of dfs.orders) expect(r.customer_email).toBe(m.get(r.customer_id));
    expect('customer_email' in dfs.orders[0]).toBe(true);
  });

  it('null_percentage on a primary key raises', () => {
    const cfg = writeFile(
      tmpDir(),
      'bad_pk.yaml',
      `
version: 1
config:
  locale: en_US
tables:
  - table_name: t1
    row_count: 3
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
        null_percentage: 0.5
      - column_name: value
        data: fake.word()
`,
    );
    expect(() => run(cfg)).toThrow();
  });
});

describe('unique foreign keys', () => {
  const cfg = 'tests/test_yaml_configs/unique_fk.yaml';

  it('no duplicates', () => {
    const managers = run(cfg).managers;
    expect(new Set(managers.map((r) => r.dept_id)).size).toBe(managers.length);
  });

  it('values exist in parent', () => {
    const dfs = run(cfg);
    const parents = new Set(dfs.departments.map((r) => r.dept_id));
    for (const r of dfs.managers) expect(parents.has(r.dept_id)).toBe(true);
  });

  it('exhaustion raises', () => {
    const c = {
      version: 1,
      config: { locale: 'en_US', seed: 99 },
      tables: [
        { table_name: 'items', row_count: 5, columns: [{ column_name: 'item_id', data: 'row_id', is_primary_key: true }] },
        {
          table_name: 'assignments',
          row_count: 10,
          columns: [
            { column_name: 'assign_id', data: 'row_id', is_primary_key: true },
            { column_name: 'item_id', data: 'foreign_key("items", "item_id", is_unique=True)' },
          ],
        },
      ],
    };
    expect(() => run(c)).toThrow(/All primary key values/);
  });

  it('deterministic with seed', () => {
    const a = frameToCsv(new TableFaker().toFrames(cfg).managers);
    const b = frameToCsv(new TableFaker().toFrames(cfg).managers);
    expect(a).toBe(b);
  });

  it('independent pool per child table', () => {
    const fkCol = { column_name: 'color_id', data: 'foreign_key("colors", "color_id", is_unique=True)' };
    const c = {
      version: 1,
      config: { locale: 'en_US', seed: 7 },
      tables: [
        { table_name: 'colors', row_count: 5, columns: [{ column_name: 'color_id', data: 'row_id', is_primary_key: true }] },
        { table_name: 'shirts', row_count: 5, columns: [{ column_name: 'shirt_id', data: 'row_id', is_primary_key: true }, fkCol] },
        { table_name: 'pants', row_count: 5, columns: [{ column_name: 'pant_id', data: 'row_id', is_primary_key: true }, fkCol] },
      ],
    };
    const dfs = run(c);
    expect(new Set(dfs.shirts.map((r) => r.color_id)).size).toBe(5);
    expect(new Set(dfs.pants.map((r) => r.color_id)).size).toBe(5);
  });
});

describe('distributions', () => {
  const cfg = 'tests/test_yaml_configs/distributions.yaml';
  const shares = (rows: Record<string, unknown>[]) => {
    const counts = new Map<unknown, number>();
    for (const r of rows) counts.set(r.customer_id, (counts.get(r.customer_id) ?? 0) + 1);
    return [...counts.values()].sort((a, b) => b - a).map((c) => c / rows.length);
  };

  it('zipf top-10 share exceeds uniform', () => {
    const dfs = run(cfg);
    const top = (s: number[]) => s.slice(0, 10).reduce((a, b) => a + b, 0);
    expect(top(shares(dfs.orders_zipf))).toBeGreaterThan(top(shares(dfs.orders_uniform)));
  });

  it('weighted_parent correlates with weights', () => {
    const dfs = run(cfg);
    const rating = mapOf(dfs.customers, 'customer_id', 'rating');
    const counts = new Map<unknown, number>();
    for (const r of dfs.orders_weighted) counts.set(r.customer_id, (counts.get(r.customer_id) ?? 0) + 1);
    const byRating = new Map<unknown, number[]>();
    for (const [cid, n] of counts) {
      const k = rating.get(cid);
      byRating.set(k, [...(byRating.get(k) ?? []), n]);
    }
    const avg = (k: number) => {
      const v = byRating.get(k) ?? [];
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
    };
    expect(avg(5)).toBeGreaterThanOrEqual(avg(4));
    expect(avg(4)).toBeGreaterThanOrEqual(avg(3));
  });

  it('deterministic with seed', () => {
    const a = new TableFaker().toFrames(cfg);
    const b = new TableFaker().toFrames(cfg);
    for (const t of ['orders_uniform', 'orders_zipf', 'orders_weighted']) expect(frameToCsv(a[t])).toBe(frameToCsv(b[t]));
  });
});
