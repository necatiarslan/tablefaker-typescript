import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadYaml } from '../src/config.js';
import { SchoolProvider } from '../src/faker/pyFaker.js';
import * as tablefaker from '../src/index.js';
import { filesWithExt, get_level, readCsv, tmpDir } from './helpers.js';

const opts = { fakeProvider: [SchoolProvider], customFunction: get_level };

describe('exports', () => {
  it('to_csv basic table', () => {
    const d = tmpDir();
    expect(tablefaker.toCsv('tests/test_basic_table.yaml', d, null, opts)).toBeTruthy();
    expect(filesWithExt(d, '.csv').length).toBeGreaterThan(0);
  });

  it('to_csv from json', () => {
    const d = tmpDir();
    expect(tablefaker.toCsv('tests/test_table.json', d, null, opts)).toBeTruthy();
    expect(filesWithExt(d, '.csv').length).toBeGreaterThan(0);
  });

  it('to_csv from yaml', () => {
    const d = tmpDir();
    tablefaker.toCsv('tests/test_table.yaml', d, null, opts);
    expect(filesWithExt(d, '.csv').length).toBeGreaterThan(0);
  });

  it('to_csv single table', () => {
    const d = tmpDir();
    const result = tablefaker.toCsv('tests/test_table.yaml', d, 'person', opts);
    expect('person' in result).toBe(true);
  });

  it.each([
    ['json', tablefaker.toJson, '.json'],
    ['sql', tablefaker.toSql, '.sql'],
    ['parquet', tablefaker.toParquet, '.parquet'],
    ['excel', tablefaker.toExcel, '.xlsx'],
  ] as const)('to_%s', (_n, fn, ext) => {
    const d = tmpDir();
    expect(fn('tests/test_table.yaml', d, null, { fakeProvider: SchoolProvider, customFunction: get_level })).toBeTruthy();
    expect(filesWithExt(d, ext).length).toBeGreaterThan(0);
  });

  it('to_deltalake', () => {
    const d = tmpDir();
    const out = tablefaker.toDeltalake('tests/test_table.yaml', join(d, 'person_delta'), 'person', opts);
    expect(existsSync(join(out.person, '_delta_log', '00000000000000000000.json'))).toBe(true);
  });

  it('toRecords / toPandas alias', () => {
    const dfs = tablefaker.toPandas('tests/test_table.yaml', null, opts);
    expect(dfs.person.length).toBeGreaterThan(0);
    expect(dfs.employee.length).toBeGreaterThan(0);
  });
});

describe('converters', () => {
  it('avro_to_yaml', () => {
    const d = tmpDir();
    const out = join(d, 'person.yaml');
    tablefaker.avroToYaml('tests/test_person.avsc', out);
    const cfg = loadYaml(readFileSync(out, 'utf-8'));
    expect(cfg.tables).toHaveLength(1);
    const col = (n: string) => cfg.tables[0].columns.find((c: { column_name: string }) => c.column_name === n);
    expect(col('id').type).toBe('Int64');
    expect(col('id').parquet_type).toBe('int64');
    expect(col('first_name')).toMatchObject({ type: 'string', parquet_type: 'string', data: 'fake.first_name()' });
    expect(col('last_name').data).toBe('fake.last_name()');
    expect(col('age').data).toBe('fake.random_int(18, 90)');
    expect(col('street_address').data).toBe('fake.street_address()');
    expect(col('city').data).toBe('fake.city()');
    expect(col('state_abbr').data).toBe('fake.state_abbr()');
    expect(col('postcode').data).toBe('fake.postcode()');
  });

  it('csv_to_yaml', () => {
    const d = tmpDir();
    const out = join(d, 'person.yaml');
    tablefaker.csvToYaml('tests/test_person.csv', out);
    expect(existsSync(out)).toBe(true);
  });

  it('csv_to_yaml infers data when missing', () => {
    const d = tmpDir();
    const csv = join(d, 'schema.csv');
    writeFileSync(csv, 'column_name,type,data\nfirst_name,string,\nage,int32,\nstatus,string,\nnotes,,\n');
    const out = join(d, 'schema.yaml');
    tablefaker.csvToYaml(csv, out);
    const cols = loadYaml(readFileSync(out, 'utf-8')).tables[0].columns;
    const data = (n: string) => cols.find((c: { column_name: string }) => c.column_name === n).data;
    expect(data('first_name')).toBe('fake.first_name()');
    expect(data('age')).toBe('fake.random_int(18, 90)');
    expect(data('status')).toBe('fake.word()');
    expect(data('notes')).toBe('fake.word()');
  });

  it('yaml_to_json', () => {
    const d = tmpDir();
    const out = tablefaker.yamlToJson('tests/test_table.yaml', join(d, 'x.json'));
    expect(JSON.parse(readFileSync(out, 'utf-8')).tables.length).toBe(2);
  });
});

describe('export_file_name', () => {
  it('csv without timestamp', () => {
    const d = tmpDir();
    tablefaker.toCsv('tests/test_yaml_configs/export_file_name.yaml', d, 'products');
    expect(existsSync(join(d, 'product_catalog.csv'))).toBe(true);
    expect(filesWithExt(d, '.csv').some((f) => f.includes('products'))).toBe(false);
  });

  it('chunked export', () => {
    const d = tmpDir();
    tablefaker.toCsv('tests/test_yaml_configs/export_file_name.yaml', d, 'customers');
    const names = filesWithExt(d, '.csv').filter((f) => f.includes('customer_list_'));
    expect(names).toHaveLength(3);
    for (const i of [1, 2, 3]) expect(names.some((n) => n.includes(`customer_list_${i}`))).toBe(true);
  });

  it.each([
    ['json', tablefaker.toJson],
    ['parquet', tablefaker.toParquet],
  ] as const)('%s without timestamp', (ext, fn) => {
    const d = tmpDir();
    fn('tests/test_yaml_configs/export_file_name.yaml', d, 'products');
    expect(existsSync(join(d, `product_catalog.${ext}`))).toBe(true);
  });

  it('backward compatibility without export_file_name', () => {
    const d = tmpDir();
    tablefaker.toCsv('tests/test_table.yaml', d, 'person', opts);
    expect(filesWithExt(d, '.csv').some((f) => f.includes('person'))).toBe(true);
  });
});

describe('dict config', () => {
  const config = {
    version: 1,
    config: { locale: 'en_US' },
    tables: [
      {
        table_name: 'person',
        row_count: 100,
        columns: [
          { column_name: 'id', data: 'row_id' },
          { column_name: 'first_name', data: 'fake.first_name()', type: 'string' },
          { column_name: 'last_name', data: 'fake.last_name()', type: 'string' },
          { column_name: 'full_name', data: 'first_name + last_name' },
          { column_name: 'age', data: 'fake.random_int(18, 90)', type: 'int32' },
        ],
      },
    ],
  };

  it('to csv', () => {
    const d = tmpDir();
    tablefaker.toCsv(config, d, null, opts);
    const files = filesWithExt(d, '.csv');
    expect(files.length).toBeGreaterThan(0);
    expect(readCsv(files[0]).rows).toHaveLength(100);
  });

  it('to records', () => {
    const rows = tablefaker.toRecords(config).person;
    expect(rows).toHaveLength(100);
    for (const r of rows) expect(r.full_name).toBe(`${r.first_name}${r.last_name}`);
    expect(Number.isInteger(rows[0].age)).toBe(true);
  });
});

describe('primary keys', () => {
  it('test_table_pk', () => {
    const d = tmpDir();
    expect(tablefaker.toCsv('tests/test_table_pk.yaml', d)).toBeTruthy();
  });
});

describe('plugins', () => {
  it('python_import of a .py plugin with tf_expose and get_table', () => {
    const dfs = tablefaker.toRecords('tests/test_plugin.yaml');
    const total = dfs.parent.reduce((s, r) => s + (r.value as number), 0);
    for (const r of dfs.child) {
      expect(r.parent_count).toBe(10);
      expect(r.summary).toBe(`10 parents, total=${total}`);
    }
  });
});
