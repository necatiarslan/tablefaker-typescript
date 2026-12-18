/** Semantic view (Snowflake-style semantic model) generation (port of tablefaker/semantic_view.py). */
import { writeFileSync } from 'node:fs';
import { Config, type ConfigSource, type TableConfig, dumpYaml } from './config.js';
import { LLMClient } from './llmClient.js';
import { _outputPath } from './relationships.js';
import { pySourceOf } from './tablefaker.js';

const FK_RE = /foreign_key\(["'](\w+)["']\s*,\s*["'](\w+)["']\)/;

export interface ColumnInfo {
  column_name: string;
  type: string;
  data_expression: string;
  is_primary_key: boolean;
  is_foreign_key: boolean;
  references_column: boolean;
  null_percentage: unknown;
  fk_table?: string;
  fk_column?: string;
}

export interface TableInfo {
  table_name: string;
  row_count: number;
  primary_keys: string[];
  columns: ColumnInfo[];
}

export interface RelationshipInfo {
  name: string;
  left_table: string;
  right_table: string;
  left_column: string;
  right_column: string;
  join_type: string;
  relationship_type: string;
}

function dataStr(data: unknown): string {
  return data === undefined ? '' : pySourceOf(data);
}

export function extractTableMetadata(tables: TableConfig[]): Record<string, TableInfo> {
  const metadata: Record<string, TableInfo> = {};
  for (const table of tables) {
    const info: TableInfo = { table_name: table.table_name, row_count: table.row_count ?? 10, primary_keys: [], columns: [] };
    for (const col of table.columns ?? []) {
      const dataExpr = dataStr(col.data);
      const isPk = Boolean(col.is_primary_key ?? false);
      const ci: ColumnInfo = {
        column_name: col.column_name,
        type: col.type ?? 'string',
        data_expression: dataExpr,
        is_primary_key: isPk,
        is_foreign_key: dataExpr.includes('foreign_key('),
        references_column: dataExpr.includes('copy_from_fk('),
        null_percentage: col.null_percentage ?? 0,
      };
      if (ci.is_foreign_key) {
        const m = FK_RE.exec(dataExpr);
        if (m) {
          ci.fk_table = m[1];
          ci.fk_column = m[2];
        }
      }
      info.columns.push(ci);
      if (isPk) info.primary_keys.push(col.column_name);
    }
    metadata[table.table_name] = info;
  }
  return metadata;
}

export function extractRelationships(tables: TableConfig[]): RelationshipInfo[] {
  const out: RelationshipInfo[] = [];
  const seen = new Set<string>();
  const pks: Record<string, string> = {};
  for (const t of tables) {
    const pk = (t.columns ?? []).find((c) => c.is_primary_key);
    if (pk) pks[t.table_name] = pk.column_name;
  }
  for (const t of tables) {
    for (const col of t.columns ?? []) {
      const cmd = dataStr(col.data);
      if (!cmd.includes('foreign_key(')) continue;
      const m = FK_RE.exec(cmd);
      if (!m) continue;
      const [, rightTable, rightCol] = m;
      if (pks[rightTable] === rightCol) {
        const key = [t.table_name, rightTable, col.column_name, rightCol].join('\u0000');
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            name: `${t.table_name}_to_${rightTable}`,
            left_table: t.table_name,
            right_table: rightTable,
            left_column: col.column_name,
            right_column: rightCol,
            join_type: 'left_outer',
            relationship_type: 'many_to_one',
          });
        }
      }
    }
  }
  return out;
}

export function classifyColumn(col: ColumnInfo): 'dimension' | 'time_dimension' | 'fact' {
  const name = col.column_name.toLowerCase();
  const type = col.type ?? 'string';
  if (col.is_primary_key) return 'dimension';
  if (col.is_foreign_key) return 'dimension';
  if (['date', 'datetime', 'timestamp', 'time'].includes(type)) return 'time_dimension';
  if (['date', 'time', 'created', 'updated', 'modified', 'datetime', 'timestamp', '_at', '_on'].some((p) => name.includes(p))) return 'time_dimension';
  if (['int32', 'int64', 'float', 'double', 'decimal', 'number'].includes(type)) {
    const factPatterns = ['amount', 'total', 'sum', 'count', 'price', 'cost', 'rate', 'salary', 'revenue', 'profit', 'tax', 'fee', 'charge', 'payment', 'balance', 'quantity', 'points', 'score', 'rating', 'capacity', 'length', 'nights', 'adults', 'children', 'subtotal', 'discount', 'weight', 'height'];
    const dimensionPatterns = ['_id', 'number', 'floor', 'level', 'type', 'status', 'year', 'month', 'day'];
    if (factPatterns.some((p) => name.includes(p))) return 'fact';
    if (dimensionPatterns.some((p) => name.includes(p))) return 'dimension';
    return name.includes('id') || name.includes('number') ? 'dimension' : 'fact';
  }
  return 'dimension';
}

export function inferDataType(colType: string): string {
  const map: Record<string, string> = {
    string: 'VARCHAR',
    text: 'VARCHAR',
    int32: 'NUMBER',
    int64: 'NUMBER',
    float: 'FLOAT',
    double: 'FLOAT',
    decimal: 'DECIMAL',
    boolean: 'BOOLEAN',
    bool: 'BOOLEAN',
    date: 'DATE',
    datetime: 'TIMESTAMP',
    timestamp: 'TIMESTAMP',
    time: 'TIME',
  };
  return map[colType] ?? 'VARCHAR';
}

async function columnDescription(table: string, col: string, type: string, expr: string, classification: string, llm: LLMClient): Promise<string> {
  if (!llm.isEnabled()) return `The ${col} column in ${table}`;
  try {
    return await llm.generateColumnDescription(table, col, type, expr, classification);
  } catch (e) {
    console.log(`Warning: LLM call failed for ${table}.${col}: ${(e as Error).message}`);
    return `The ${col} column in ${table}`;
  }
}

export async function buildSemanticModel(metadata: Record<string, TableInfo>, relationships: RelationshipInfo[], llm: LLMClient): Promise<Record<string, unknown>> {
  const tableNames = Object.keys(metadata);
  const first = tableNames[0] ?? 'model';
  let description = `Semantic model containing ${tableNames.length} tables`;
  if (llm.isEnabled()) {
    try {
      description = await llm.generateModelDescription(tableNames);
    } catch (e) {
      console.log(`Warning: LLM call failed for model description: ${(e as Error).message}`);
    }
  }
  const model: Record<string, unknown> = { name: `${first}_semantic_model`, description, tables: [] as unknown[] };
  for (const [tableName, info] of Object.entries(metadata)) {
    let tableDesc = `Logical table for ${tableName}`;
    if (llm.isEnabled()) {
      try {
        tableDesc = await llm.generateTableDescription(tableName, info.columns.map((c) => c.column_name));
      } catch (e) {
        console.log(`Warning: LLM call failed for table ${tableName}: ${(e as Error).message}`);
      }
    }
    const logical: Record<string, unknown> = {
      name: tableName,
      description: tableDesc,
      base_table: { database: '<database>', schema: '<schema>', table: tableName },
    };
    if (info.primary_keys.length) logical.primary_key = { columns: info.primary_keys };
    const dims: unknown[] = [];
    const times: unknown[] = [];
    const facts: unknown[] = [];
    for (const col of info.columns) {
      const classification = classifyColumn(col);
      const colDef: Record<string, unknown> = {
        name: col.column_name,
        description: await columnDescription(tableName, col.column_name, col.type ?? 'string', col.data_expression ?? '', classification, llm),
        expr: col.column_name,
        data_type: inferDataType(col.type ?? 'string'),
      };
      if (col.is_primary_key) colDef.unique = true;
      if (classification === 'dimension') dims.push(colDef);
      else if (classification === 'time_dimension') times.push(colDef);
      else facts.push(colDef);
    }
    if (dims.length) logical.dimensions = dims;
    if (times.length) logical.time_dimensions = times;
    if (facts.length) logical.facts = facts;
    (model.tables as unknown[]).push(logical);
  }
  if (relationships.length) {
    model.relationships = relationships.map((r) => ({
      name: r.name,
      left_table: r.left_table,
      right_table: r.right_table,
      relationship_columns: [{ left_column: r.left_column, right_column: r.right_column }],
      join_type: r.join_type,
      relationship_type: r.relationship_type,
    }));
  }
  return model;
}

export async function generateSemanticView(configSource: ConfigSource, targetFilePath: string | null = null, llmConfigPath: string | null = null, llmClient?: LLMClient): Promise<string> {
  const llm = llmClient ?? new LLMClient(llmConfigPath);
  if (typeof configSource !== 'string' && (configSource === null || typeof configSource !== 'object')) {
    throw new Error('Unsupported config source for semantic view generation');
  }
  const conf = new Config(configSource);
  const tables = conf.config.tables ?? [];
  const model = await buildSemanticModel(extractTableMetadata(tables), extractRelationships(tables), llm);
  const out = _outputPath(configSource, targetFilePath, '_semantic_view.yml', 'semantic_view.yml');
  writeFileSync(out, dumpYaml(model), 'utf-8');
  return out;
}
