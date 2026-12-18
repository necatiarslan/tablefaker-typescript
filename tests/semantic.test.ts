import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dumpYaml, loadYaml } from '../src/config.js';
import type { LLMClient } from '../src/llmClient.js';
import { generateRelationships } from '../src/relationships.js';
import * as smm from '../src/semanticModelMetrics.js';
import * as sv from '../src/semanticView.js';
import { tmpDir } from './helpers.js';

const disabled = { isEnabled: () => false } as unknown as LLMClient;

function writeRelConfig(dir: string): string {
  const p = join(dir, 'cfg.yaml');
  writeFileSync(
    p,
    dumpYaml({
      tables: [
        {
          table_name: 'customers',
          columns: [
            { column_name: 'id', is_primary_key: true, data: '1' },
            { column_name: 'code', data: 'fake.word()' },
          ],
        },
        {
          table_name: 'orders',
          columns: [
            { column_name: 'id', is_primary_key: true, data: '1' },
            { column_name: 'customer_id', data: 'foreign_key("customers", "id")' },
            { column_name: 'billing_customer_id', data: 'foreign_key("customers", "id")' },
            { column_name: 'customer_code', data: 'foreign_key("customers", "code")' },
          ],
        },
      ],
    }),
  );
  return p;
}

describe('relationships', () => {
  it('includes only FK -> PK', () => {
    const d = tmpDir();
    const out = generateRelationships(writeRelConfig(d));
    expect(out.endsWith('cfg_table_relationships.yml')).toBe(true);
    const result = loadYaml(readFileSync(join(d, 'cfg_table_relationships.yml'), 'utf-8'));
    expect(result.relationships).toHaveLength(1);
    expect(result.relationships[0]).toEqual({
      name: 'orders_to_customers',
      left_table: 'orders',
      right_table: 'customers',
      relationship_columns: [
        { left_column: 'billing_customer_id', right_column: 'id' },
        { left_column: 'customer_id', right_column: 'id' },
      ],
      join_type: 'left_outer',
      relationship_type: 'many_to_one',
    });
  });

  it('target directory and file', () => {
    const d = tmpDir();
    const cfg = writeRelConfig(d);
    const target = join(d, 'exports');
    mkdirSync(target);
    expect(generateRelationships(cfg, target)).toBe(join(target, 'cfg_table_relationships.yml'));
    expect(existsSync(join(target, 'cfg_table_relationships.yml'))).toBe(true);
    const file = join(d, 'custom_relationships.yml');
    expect(generateRelationships(cfg, file)).toBe(file);
    expect(existsSync(file)).toBe(true);
  });
});

const sampleTables = () => [
  {
    table_name: 'customers',
    columns: [
      { column_name: 'id', type: 'int64', is_primary_key: true, data: '1' },
      { column_name: 'name', type: 'string', data: 'fake.name()' },
    ],
  },
  {
    table_name: 'orders',
    columns: [
      { column_name: 'id', type: 'int64', is_primary_key: true, data: '1' },
      { column_name: 'customer_id', type: 'int64', data: 'foreign_key("customers", "id")' },
      { column_name: 'total_amount', type: 'float', data: '100.0' },
      { column_name: 'created_at', type: 'datetime', data: 'fake.date_time()' },
    ] as Array<Record<string, unknown>>,
  },
];

describe('semantic view', () => {
  it('extracts FK details', () => {
    const md = sv.extractTableMetadata(sampleTables() as never);
    const fk = md.orders.columns.find((c) => c.column_name === 'customer_id')!;
    expect(fk.is_foreign_key).toBe(true);
    expect(fk.fk_table).toBe('customers');
    expect(fk.fk_column).toBe('id');
    expect(md.orders.primary_keys).toEqual(['id']);
  });

  it('relationships only use FK -> PK', () => {
    const tables = sampleTables();
    tables[1].columns.push({ column_name: 'customer_name', type: 'string', data: 'foreign_key("customers", "name")' });
    const rels = sv.extractRelationships(tables as never);
    expect(rels).toHaveLength(1);
    expect(rels[0]).toMatchObject({ left_table: 'orders', right_table: 'customers', left_column: 'customer_id', right_column: 'id' });
  });

  it('classifies columns and infers data types', () => {
    const c = (o: Record<string, unknown>) => sv.classifyColumn(o as never);
    expect(c({ column_name: 'id', type: 'int64', is_primary_key: true })).toBe('dimension');
    expect(c({ column_name: 'customer_id', type: 'int64', is_foreign_key: true })).toBe('dimension');
    expect(c({ column_name: 'created_at', type: 'datetime' })).toBe('time_dimension');
    expect(c({ column_name: 'total_amount', type: 'float' })).toBe('fact');
    expect(c({ column_name: 'status', type: 'string' })).toBe('dimension');
    expect(sv.inferDataType('int64')).toBe('NUMBER');
    expect(sv.inferDataType('datetime')).toBe('TIMESTAMP');
    expect(sv.inferDataType('string')).toBe('VARCHAR');
  });

  it('builds a model without the LLM', async () => {
    const model = (await sv.buildSemanticModel(sv.extractTableMetadata(sampleTables() as never), sv.extractRelationships(sampleTables() as never), disabled)) as any;
    expect(model.name.endsWith('_semantic_model')).toBe(true);
    expect(model.description).toContain('Semantic model containing');
    expect(model.tables).toHaveLength(2);
    const customers = model.tables.find((t: any) => t.name === 'customers');
    expect(customers.dimensions.find((d: any) => d.name === 'id').unique).toBe(true);
    expect(model.relationships[0].relationship_columns[0]).toEqual({ left_column: 'customer_id', right_column: 'id' });
  });

  it('writes semantic_view.yml for a dict source', async () => {
    const d = tmpDir();
    const out = await sv.generateSemanticView({ tables: sampleTables() } as never, d, 'ignored.yaml', disabled);
    expect(out).toBe(join(d, 'semantic_view.yml'));
    const written = loadYaml(readFileSync(out, 'utf-8'));
    expect(written.tables[0].base_table.database).toBe('<database>');
  });

  it('uses the LLM for descriptions when enabled', async () => {
    const llm = {
      isEnabled: () => true,
      generateModelDescription: async () => 'MODEL',
      generateTableDescription: async (t: string) => `TABLE ${t}`,
      generateColumnDescription: async (_t: string, c: string) => {
        if (c === 'name') throw new Error('boom');
        return `COL ${c}`;
      },
    } as unknown as LLMClient;
    const model = (await sv.buildSemanticModel(sv.extractTableMetadata(sampleTables() as never), [], llm)) as any;
    expect(model.description).toBe('MODEL');
    expect(model.tables[0].description).toBe('TABLE customers');
    expect(model.tables[0].dimensions[1].description).toBe('The name column in customers');
  });
});

describe('semantic model metrics', () => {
  it('analyzes the model and infers Hospitality', () => {
    const summary = smm.analyzeSemanticModel({
      name: 'hotel_analytics',
      description: 'Reservation and room occupancy tracking',
      tables: [
        {
          name: 'reservation',
          description: 'Hotel bookings',
          dimensions: [{ name: 'reservation_id', data_type: 'NUMBER' }],
          time_dimensions: [{ name: 'checkin_date', data_type: 'DATE' }],
          facts: [{ name: 'room_revenue', data_type: 'NUMBER', expr: 'room_revenue' }],
          metrics: [{ name: 'booking_count', expr: 'COUNT(*)' }],
        },
      ],
      relationships: [{ name: 'reservation_to_room', left_table: 'reservation', right_table: 'room', relationship_type: 'many_to_one' }],
    });
    expect(summary.model_name).toBe('hotel_analytics');
    expect(summary.tables.reservation.facts[0].name).toBe('room_revenue');
    expect(summary.relationships[0].left_table).toBe('reservation');
    expect(summary.industry).toBe('Hospitality');
  });

  it('sanitizer fallback quotes descriptions', () => {
    const parsed = smm.parseMetricsFromResponse(
      '```yaml\n- name: occupancy_rate\n  description: Occupancy ratio: sold / available\n  expr: SUM(reservation.rooms_sold) / NULLIF(SUM(reservation.rooms_available), 0)\n```',
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe('occupancy_rate');
    expect(parsed[0].description).toContain('Occupancy ratio');
    expect(parsed[0].expr.startsWith('SUM(')).toBe(true);
  });

  it('validates and enhances metrics', () => {
    const out = smm.validateAndEnhanceMetrics(
      [
        { name: 'total_revenue', expr: 'SUM(invoice.amount)' },
        { name: 'invalid_missing_expr' },
        'not_a_dict',
        { name: 'adr', description: 'Average daily rate', expr: 'x', access_modifier: 'private_access', synonyms: ['average daily rate'] },
      ],
      { tables: {} },
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ name: 'total_revenue', description: 'Business metric: total_revenue', expr: 'SUM(invoice.amount)', synonyms: ['revenue total'], access_modifier: 'public_access' });
    expect(out[1].name).toBe('adr');
    expect('access_modifier' in out[1]).toBe(false);
    expect('synonyms' in out[1]).toBe(false);
  });

  it('raises when the LLM is disabled', async () => {
    const d = tmpDir();
    const p = join(d, 'semantic.yml');
    writeFileSync(p, 'name: x\ntables: []\n');
    await expect(smm.generateModelMetrics(p, null, 10, null, disabled)).rejects.toThrow(/LLM is not enabled/);
  });

  it('runs the 4-step pipeline and writes YAML', async () => {
    const d = tmpDir();
    const p = join(d, 'semantic.yml');
    writeFileSync(p, dumpYaml({ name: 'sales_model', description: 'Sales analytics', tables: [{ name: 'invoice', facts: [{ name: 'amount', data_type: 'NUMBER', expr: 'amount' }] }] }));
    const prompts: string[] = [];
    const responses = [
      'Retail',
      '```yaml\n- name: average_order_value\n  description: "AOV"\n```',
      '```yaml\n- name: total_amount\n  description: "Total amount"\n  expr: SUM(invoice.amount)\n```',
      '```yaml\n- name: avg_amount\n  description: "Average"\n  expr: AVG(invoice.amount)\n```',
    ];
    const llm = {
      isEnabled: () => true,
      generate: async (prompt: string) => {
        prompts.push(prompt);
        return responses[prompts.length - 1];
      },
    } as unknown as LLMClient;
    const outDir = join(d, 'exports');
    mkdirSync(outDir);
    const out = await smm.generateModelMetrics(p, 'ignored.yaml', 2, outDir, llm);
    expect(out).toBe(join(outDir, 'semantic_generated_metrics.yml'));
    expect(prompts[1]).toContain('Retail industry');
    const written = loadYaml(readFileSync(out, 'utf-8'));
    expect(written.metrics.map((m: any) => m.name)).toEqual(['total_amount', 'avg_amount']);
    expect(written.comments).toContain('Generated 2 business metrics');
  });
});
