import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Config, toRecords, toSql } from '../src/index.js';
import { parseNullPercentage, parseNullPercentge } from '../src/util.js';
import { filesWithExt, tmpDir } from './helpers.js';

describe('parseNullPercentage', () => {
  it.each([
    [0.5, 0.5],
    [0.0, 0.0],
    [1.0, 1.0],
    [50, 0.5],
    [100, 1.0],
    ['50%', 0.5],
    ['%50', 0.5],
    ['invalid', 0.0],
    [-1, 0.0],
  ])('%s -> %s', (input, expected) => {
    expect(parseNullPercentage(input)).toBe(expected);
  });
  it('old name still works', () => {
    expect(parseNullPercentge(0.25)).toBe(0.25);
  });
});

describe('Config static methods', () => {
  it('avro types', () => {
    expect(Config.avroTypeToTablefakerType('string')).toBe('string');
    expect(Config.avroTypeToTablefakerType('int')).toBe('Int32');
    expect(Config.avroTypeToTablefakerType('long')).toBe('Int64');
    expect(Config.avroTypeToTablefakerType('boolean')).toBe('boolean');
    expect(Config.avroTypeToTablefakerType(['null', 'string'])).toBe('string');
    expect(Config.avroTypeToTablefakerType('unknown_type')).toBe('string');
  });
  it('name inference', () => {
    expect(Config.inferDataExpressionFromColumnName('first_name', 'string')).toBe('fake.first_name()');
    expect(Config.inferDataExpressionFromColumnName('street_address', 'string')).toBe('fake.street_address()');
    expect(Config.inferDataExpressionFromColumnName('status', 'string')).toBeNull();
  });
});

describe('typed output', () => {
  const config = {
    version: 1,
    config: { locale: 'en_US' },
    tables: [
      {
        table_name: 'sample',
        row_count: 5,
        columns: [
          { column_name: 'id', data: 'row_id' },
          { column_name: 'name', data: 'fake.first_name()', type: 'string' },
          { column_name: 'age', data: 'fake.random_int(18, 90)', type: 'int32' },
        ],
      },
    ],
  };
  it('returns rows with the configured columns', () => {
    const rows = toRecords(config).sample;
    expect(rows).toHaveLength(5);
    expect(new Set(Object.keys(rows[0]))).toEqual(new Set(['id', 'name', 'age']));
  });
});

describe('SQL export', () => {
  const sqlOf = (cfg: unknown) => {
    const d = tmpDir();
    toSql(cfg as never, d);
    const files = filesWithExt(d, '.sql');
    expect(files.length).toBeGreaterThan(0);
    return readFileSync(files[0], 'utf-8');
  };
  const one = (table: string, columns: unknown[], extra: Record<string, unknown> = {}, rowCount = 3) => ({
    version: 1,
    config: { locale: 'en_US', ...extra },
    tables: [{ table_name: table, row_count: rowCount, columns }],
  });

  it('preserves identifiers', () => {
    const content = sqlOf(
      one('orders', [
        { column_name: 'order_id', data: 'row_id' },
        { column_name: 'description', data: 'fake.sentence()', type: 'string' },
      ]),
    );
    expect(content).toContain('INSERT INTO orders');
    expect(content).toContain('(order_id, description)');
  });

  it('escapes single quotes', () => {
    expect(sqlOf(one('quotes_test', [{ column_name: 'val', data: '"it\'s a test"', type: 'string' }], {}, 1))).toContain("''");
  });

  it('keeps MSSQL-style names', () => {
    expect(sqlOf(one('[schema].[dbo].[orders]', [{ column_name: 'order_id', data: 'row_id' }], {}, 1))).toContain('INSERT INTO [schema].[dbo].[orders]');
  });

  it('writes NULL for null_percentage', () => {
    const content = sqlOf(
      one(
        '[schema].[dbo].[orders]',
        [
          { column_name: 'order_id', data: 'row_id' },
          { column_name: 'order_date', data: 'fake.date()', null_percentage: 0.5 },
        ],
        { seed: 19 },
        5,
      ),
    );
    expect(content).toContain('NULL');
  });
});

describe('null_percentage', () => {
  it('applies', () => {
    const rows = toRecords({
      version: 1,
      config: { locale: 'en_US' },
      tables: [
        {
          table_name: 'nullable',
          row_count: 100,
          columns: [
            { column_name: 'id', data: 'row_id' },
            { column_name: 'optional', data: 'fake.word()', null_percentage: 0.5 },
          ],
        },
      ],
    }).nullable;
    const nulls = rows.filter((r) => r.optional === null).length;
    expect(nulls).toBeGreaterThan(0);
    expect(nulls).toBeLessThan(100);
  });
});
