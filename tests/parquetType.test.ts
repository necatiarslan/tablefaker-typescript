import { readFileSync } from 'node:fs';
import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { describe, expect, it } from 'vitest';
import { parseParquetType } from '../src/exporters/parquet.js';
import { toCsv, toParquet } from '../src/index.js';
import { filesWithExt, tmpDir, writeFile } from './helpers.js';

function readParquet(path: string) {
  const b = readFileSync(path);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  const md = parquetMetadata(ab);
  const fields = Object.fromEntries(md.schema.slice(1).map((e) => [e.name, e]));
  return { ab, fields };
}

const BASIC = `
version: 1
tables:
  - table_name: product
    row_count: 5
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
        parquet_type: int32
      - column_name: name
        data: fake.word()
        parquet_type: string
      - column_name: price
        data: round(random.uniform(1.0, 100.0), 2)
        parquet_type: float32
      - column_name: quantity
        data: random.randint(1, 500)
        parquet_type: int16
`;

const DECIMAL = `
version: 1
tables:
  - table_name: order_line
    row_count: 5
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
      - column_name: amount
        data: round(random.uniform(10.0, 9999.99), 2)
        parquet_type: decimal128(10, 2)
`;

function exportOne(yaml: string) {
  const d = tmpDir();
  toParquet(writeFile(d, 'c.yaml', yaml), d);
  const files = filesWithExt(d, '.parquet');
  expect(files).toHaveLength(1);
  return readParquet(files[0]);
}

describe('parquet_type', () => {
  it('basic types', () => {
    const { fields } = exportOne(BASIC);
    expect(fields.id.type).toBe('INT32');
    expect(fields.id.logical_type).toBeUndefined();
    expect(fields.name).toMatchObject({ type: 'BYTE_ARRAY', converted_type: 'UTF8' });
    expect(fields.price.type).toBe('FLOAT');
    expect(fields.quantity).toMatchObject({ type: 'INT32', logical_type: { type: 'INTEGER', bitWidth: 16, isSigned: true } });
  });

  it('decimal128', async () => {
    const { fields, ab } = exportOne(DECIMAL);
    expect(fields.amount).toMatchObject({ type: 'FIXED_LEN_BYTE_ARRAY', logical_type: { type: 'DECIMAL', precision: 10, scale: 2 } });
    const rows = await parquetReadObjects({ file: ab });
    for (const r of rows) expect(typeof r.amount).toBe('number');
  });

  it('no parquet_type still works', () => {
    const { fields } = exportOne(`
version: 1
tables:
  - table_name: employee
    row_count: 5
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
      - column_name: name
        data: fake.name()
      - column_name: salary
        data: random.randint(50000, 120000)
`);
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(['id', 'name', 'salary']));
    expect(fields.salary.type).toBe('INT64');
  });

  it('type and parquet_type coexist (parquet_type wins in file)', () => {
    const { fields } = exportOne(`
version: 1
tables:
  - table_name: item
    row_count: 5
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
        type: int32
        parquet_type: int64
      - column_name: label
        data: fake.word()
`);
    expect(fields.id.type).toBe('INT64');
  });

  it('unknown parquet_type raises', () => {
    const d = tmpDir();
    const cfg = writeFile(
      d,
      'bad.yaml',
      `
version: 1
tables:
  - table_name: bad
    row_count: 2
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
        parquet_type: not_a_real_type
`,
    );
    expect(() => toParquet(cfg, d)).toThrow(/Unknown parquet_type/);
  });

  it('ignored for csv', () => {
    const d = tmpDir();
    toCsv(writeFile(d, 'c.yaml', BASIC), d);
    expect(filesWithExt(d, '.csv')).toHaveLength(1);
  });

  it('parses every documented simple type', () => {
    const cases: Record<string, unknown> = {
      int8: { kind: 'int', bits: 8, signed: true },
      int16: { kind: 'int', bits: 16, signed: true },
      int32: { kind: 'int', bits: 32, signed: true },
      int64: { kind: 'int', bits: 64, signed: true },
      uint8: { kind: 'int', bits: 8, signed: false },
      uint16: { kind: 'int', bits: 16, signed: false },
      uint32: { kind: 'int', bits: 32, signed: false },
      uint64: { kind: 'int', bits: 64, signed: false },
      float16: { kind: 'float', bits: 16 },
      float32: { kind: 'float', bits: 32 },
      float64: { kind: 'float', bits: 64 },
      double: { kind: 'float', bits: 64 },
      string: { kind: 'string' },
      utf8: { kind: 'string' },
      large_string: { kind: 'string' },
      large_utf8: { kind: 'string' },
      binary: { kind: 'binary' },
      large_binary: { kind: 'binary' },
      bool: { kind: 'bool' },
      boolean: { kind: 'bool' },
      date32: { kind: 'date' },
      date64: { kind: 'date' },
      'time32[s]': { kind: 'time', unit: 's' },
      'time32[ms]': { kind: 'time', unit: 'ms' },
      'time64[us]': { kind: 'time', unit: 'us' },
      'time64[ns]': { kind: 'time', unit: 'ns' },
      'timestamp[s]': { kind: 'timestamp', unit: 's' },
      'timestamp[ms]': { kind: 'timestamp', unit: 'ms' },
      'timestamp[us]': { kind: 'timestamp', unit: 'us' },
      'timestamp[ns]': { kind: 'timestamp', unit: 'ns' },
    };
    for (const [s, expected] of Object.entries(cases)) expect(parseParquetType(s), s).toMatchObject(expected as object);
  });

  it('parses decimal128 variants', () => {
    expect(parseParquetType('decimal128(10, 2)')).toEqual({ kind: 'decimal', precision: 10, scale: 2 });
    expect(parseParquetType('decimal128(18,6)')).toEqual({ kind: 'decimal', precision: 18, scale: 6 });
    expect(parseParquetType('decimal128( 5 , 3 )')).toEqual({ kind: 'decimal', precision: 5, scale: 3 });
  });
});
