/** Config loading/validation and schema converters (port of tablefaker/config.py). */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import * as util from './util.js';

export interface ColumnConfig {
  column_name: string;
  data: unknown;
  type?: string;
  is_primary_key?: boolean;
  null_percentage?: unknown;
  parquet_type?: string;
  description?: string;
  [key: string]: unknown;
}

export interface TableConfig {
  table_name: string;
  row_count?: number;
  start_row_id?: number;
  export_file_count?: number;
  export_file_row_count?: number;
  export_file_name?: string;
  description?: string;
  columns: ColumnConfig[];
  [key: string]: unknown;
}

export interface TableFakerConfig {
  version?: number;
  config?: {
    locale?: string;
    seed?: number;
    infer_entity_attrs_by_name?: boolean;
    python_import?: string[];
    community_providers?: string[];
    [key: string]: unknown;
  };
  tables: TableConfig[];
  [key: string]: unknown;
}

export type ConfigSource = string | TableFakerConfig | Record<string, unknown>;

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Parse YAML like PyYAML's safe_load (YAML 1.1 booleans etc.). */
export function loadYaml(text: string): any {
  return YAML.parse(text, { version: '1.1', schema: 'yaml-1.1', intAsBigInt: false, maxAliasCount: -1 });
}

/** Serialize like PyYAML's safe_dump(sort_keys=False). */
export function dumpYaml(value: unknown): string {
  return YAML.stringify(value, { indentSeq: false, lineWidth: 80, minContentWidth: 0, singleQuote: true });
}

export class Config {
  config: TableFakerConfig;
  filePath: string | null;

  constructor(source: ConfigSource) {
    if (typeof source === 'string') {
      const abs = path.resolve(source);
      util.log(`received config ${abs}`, util.FOREGROUND_COLOR.GREEN);
      this.filePath = abs;
      this.config = undefined as unknown as TableFakerConfig;
      this.loadConfigFile();
    } else if (source !== null && typeof source === 'object') {
      this.config = source as TableFakerConfig;
      this.filePath = null;
    } else {
      throw new Error('Config source should be a file path or an object');
    }
    this.validateConfig();
  }

  /** Python-compatible alias */
  get file_path(): string | null {
    return this.filePath;
  }

  toJson(targetFilePath: string | null = null): string {
    let target = targetFilePath ?? '.';
    if (isDir(target)) target = path.join(target, util.getTempFilename('config') + '.json');
    writeFileSync(target, pyJsonDumps(this.config, 4));
    return target;
  }

  loadConfigFile(): void {
    const fp = this.filePath;
    if (typeof fp === 'string' && isFile(fp)) {
      const text = readFileSync(fp, 'utf-8');
      if (fp.endsWith('.yaml')) this.config = loadYaml(text);
      else if (fp.endsWith('.json')) this.config = JSON.parse(text);
      else throw new Error(`Unsupported config file type ${fp}`);
    } else {
      throw new Error(`${fp} file not found`);
    }
  }

  validateConfig(): void {
    const cfg = this.config as any;
    if (cfg === null || typeof cfg !== 'object' || !('tables' in cfg)) throw new Error('Config file should have tables node');
    if (!cfg.tables || cfg.tables.length === 0) throw new Error('Config file should contain at least 1 table');
    for (const table of cfg.tables) {
      if (!table || !('table_name' in table)) throw new Error('Table should have a table_name attribute');
      const tableName = table.table_name;
      if (!('columns' in table)) throw new Error(`${tableName} table should have a columns attribute`);
      if (!table.columns || table.columns.length === 0) throw new Error(`${tableName} table should have at least 1 table`);
      for (const column of table.columns) {
        if (!column || !('column_name' in column)) throw new Error(`${tableName} table have a column without a column_name attribute`);
        if (!('data' in column)) throw new Error(`${tableName} table ${column.column_name} column do not have a data attribute`);
      }
    }
  }

  getPythonImport(): string[] {
    return (this.config.config?.python_import as string[] | undefined) ?? [];
  }

  /** Parse `module(ClassName)` entries into [module, class] pairs. */
  getCommunityProviders(): Array<[string, string]> {
    const providers = this.config.config?.community_providers;
    if (!providers) return [];
    const out: Array<[string, string]> = [];
    for (const p of providers) {
      const open = p.indexOf('(');
      const close = p.indexOf(')');
      if (open >= 0 && close >= 0) out.push([p.slice(0, open).trim(), p.slice(open + 1, close).trim()]);
    }
    return out;
  }

  // ----- avro / csv converters --------------------------------------------

  static avroTypeToTablefakerType(avroType: unknown): string {
    if (Array.isArray(avroType)) {
      const nonNull = avroType.filter((t) => t !== 'null');
      return nonNull.length === 1 ? Config.avroTypeToTablefakerType(nonNull[0]) : 'string';
    }
    if (avroType !== null && typeof avroType === 'object') {
      const t = (avroType as any).type;
      if (t === 'int' && (avroType as any).logicalType === 'date') return 'date';
      return Config.avroTypeToTablefakerType(t);
    }
    switch (avroType) {
      case 'string':
      case 'uuid':
        return 'string';
      case 'bytes':
      case 'decimal':
        return 'object';
      case 'int':
        return 'Int32';
      case 'date':
        return 'datetime64[ns]';
      case 'long':
        return 'Int64';
      case 'timestamp-millis':
      case 'timestamp-micros':
        return 'datetime64[ns]';
      case 'float':
        return 'float32';
      case 'double':
        return 'float64';
      case 'boolean':
        return 'boolean';
      case 'enum':
        return 'category';
      default:
        return 'string';
    }
  }

  static avroTypeToParquetType(avroType: unknown): string {
    if (Array.isArray(avroType)) {
      const nonNull = avroType.filter((t) => t !== 'null');
      return nonNull.length === 1 ? Config.avroTypeToParquetType(nonNull[0]) : 'string';
    }
    if (avroType !== null && typeof avroType === 'object') {
      const o = avroType as any;
      switch (o.logicalType) {
        case 'date':
          return 'date32';
        case 'timestamp-millis':
          return 'timestamp[ms]';
        case 'timestamp-micros':
          return 'timestamp[us]';
        case 'decimal':
          return `decimal128(${Math.trunc(Number(o.precision ?? 10))}, ${Math.trunc(Number(o.scale ?? 2))})`;
        case 'uuid':
          return 'string';
      }
      return Config.avroTypeToParquetType(o.type);
    }
    switch (avroType) {
      case 'string':
      case 'uuid':
      case 'enum':
        return 'string';
      case 'bytes':
        return 'binary';
      case 'int':
        return 'int32';
      case 'long':
        return 'int64';
      case 'float':
        return 'float32';
      case 'double':
        return 'float64';
      case 'boolean':
        return 'boolean';
      case 'date':
        return 'date32';
      case 'timestamp-millis':
        return 'timestamp[ms]';
      case 'timestamp-micros':
        return 'timestamp[us]';
      case 'decimal':
        return 'decimal128(10, 2)';
      default:
        return 'string';
    }
  }

  static defaultDataExpressionByType(pandasType: string | null | undefined): string {
    const t = (pandasType ?? '').toLowerCase();
    if (t.includes('string') || t.includes('str')) return 'fake.word()';
    if (t.includes('date') || t.includes('time')) return 'fake.date()';
    if (t.includes('int')) return 'fake.random_int(0, 100)';
    if (t.includes('float')) return 'fake.pyfloat()';
    if (t.includes('boolean') || t.includes('bool')) return 'fake.pybool()';
    return 'None';
  }

  static inferDataExpressionFromColumnName(columnName: string | null | undefined, _pandasType = ''): string | null {
    const name = (columnName ?? '').trim().toLowerCase().replace(/-/g, '_').replace(/ /g, '_');
    const exact: Record<string, string> = {
      first_name: 'fake.first_name()',
      last_name: 'fake.last_name()',
      full_name: 'fake.name()',
      email: 'fake.email()',
      phone: 'fake.phone_number()',
      phone_number: 'fake.phone_number()',
      street_address: 'fake.street_address()',
      address: 'fake.street_address()',
      city: 'fake.city()',
      state: 'fake.state()',
      state_abbr: 'fake.state_abbr()',
      postcode: 'fake.postcode()',
      postal_code: 'fake.postcode()',
      zip: 'fake.zipcode()',
      zip_code: 'fake.zipcode()',
      date_of_birth: 'fake.date_of_birth(minimum_age=18, maximum_age=90)',
      dob: 'fake.date_of_birth(minimum_age=18, maximum_age=90)',
      age: 'fake.random_int(18, 90)',
      gender: "random.choice(['male', 'female'])",
    };
    if (name in exact) return exact[name];
    if (name.endsWith('_email')) return 'fake.email()';
    if (name.endsWith('_phone') || name.endsWith('_phone_number')) return 'fake.phone_number()';
    if (name.endsWith('_first_name')) return 'fake.first_name()';
    if (name.endsWith('_last_name')) return 'fake.last_name()';
    if (name.endsWith('_city')) return 'fake.city()';
    if (name.endsWith('_state')) return 'fake.state()';
    if (name.endsWith('_state_abbr')) return 'fake.state_abbr()';
    if (name.endsWith('_postcode') || name.endsWith('_postal_code')) return 'fake.postcode()';
    if (name.endsWith('_zip') || name.endsWith('_zip_code')) return 'fake.zipcode()';
    for (const key of Object.keys(exact)) if (key.includes(name)) return exact[key];
    return null;
  }

  static avroToYaml(avroFilePath: string, targetFilePath: string | null = null): string {
    if (!isFile(avroFilePath)) throw new Error(`${avroFilePath} file not found`);
    let target = targetFilePath ?? '.';
    const schema = JSON.parse(readFileSync(avroFilePath, 'utf-8'));
    if (!('type' in schema) || schema.type !== 'record') throw new Error('Only Avro record type is supported');
    const tableName: string = schema.name;
    if (isDir(target)) target = path.join(target, util.getTempFilename(tableName) + '.yaml');

    const columns: Record<string, unknown>[] = [];
    const yamlStruct = { version: 1, config: { locale: 'en_US' }, tables: [{ table_name: tableName.toLowerCase(), row_count: 10, columns }] };
    if (!('fields' in schema)) throw new Error('Avro schema does not have fields');

    for (const field of schema.fields ?? []) {
      const name = field.name;
      const ftype = field.type;
      const col: Record<string, unknown> = { column_name: name };
      const mapped = Config.avroTypeToTablefakerType(ftype);
      if (mapped) col.type = mapped === 'bool' ? 'boolean' : mapped;
      const parquetMapped = Config.avroTypeToParquetType(ftype);
      if (parquetMapped) col.parquet_type = parquetMapped;
      const pandasType = String(col.type ?? '').toLowerCase();
      col.data = Config.inferDataExpressionFromColumnName(name, pandasType) ?? Config.defaultDataExpressionByType(pandasType);
      if (Array.isArray(ftype) && ftype.includes('null')) col.null_percentage = 0.1;
      if ('doc' in field) col.description = String(field.doc).replace(/\n/g, ' ');
      columns.push(col);
    }
    writeFileSync(target, dumpYaml(yamlStruct), 'utf-8');
    return target;
  }

  static csvToYaml(csvFilePath: string, targetFilePath: string | null = null): string {
    if (!isFile(csvFilePath)) throw new Error(`${csvFilePath} file not found`);
    let target = targetFilePath ?? '.';
    if (isDir(target)) target = path.join(target, util.getTempFilename('config') + '.yaml');
    const tableName = path.basename(csvFilePath, path.extname(csvFilePath));
    const columns: Record<string, unknown>[] = [];
    const yamlStruct = { version: 1, config: { locale: 'en_US' }, tables: [{ table_name: tableName.toLowerCase(), row_count: 10, columns }] };

    const rows = parseCsv(readFileSync(csvFilePath, 'utf-8'));
    const header = rows.shift() ?? [];
    util.log('csv columns:' + header.join(', '), util.FOREGROUND_COLOR.GREEN);
    if (!header.includes('column_name')) throw new Error("'column_name' is not a column in the csv file");
    const allowed = ['column_name', 'type', 'data', 'null_percentage', 'description'];
    util.log('columns will be used in csv: ' + header.filter((c) => allowed.includes(c)).join(', '), util.FOREGROUND_COLOR.GREEN);
    const unused = header.filter((c) => !allowed.includes(c));
    if (unused.length) util.log('columns will NOT be used in csv: ' + unused.join(', '), util.FOREGROUND_COLOR.YELLOW);

    const idx = (c: string) => header.indexOf(c);
    const cell = (row: string[], c: string): string | null => {
      const i = idx(c);
      if (i < 0) return null;
      const v = row[i];
      return v === undefined || v === '' ? null : v;
    };
    for (const row of rows) {
      if (row.length === 1 && row[0] === '') continue;
      const colName = cell(row, 'column_name');
      const col: Record<string, unknown> = { column_name: csvScalar(colName) };
      const type = cell(row, 'type');
      if (type !== null && !isNumericString(type)) col.type = type;
      const data = cell(row, 'data');
      if (data !== null && !isNumericString(data)) col.data = data;
      if (!('data' in col)) {
        const inferred = Config.inferDataExpressionFromColumnName(String(col.column_name ?? ''), String(col.type ?? ''));
        if (inferred !== null) col.data = inferred;
        else if ('type' in col) col.data = Config.defaultDataExpressionByType(String(col.type));
        else col.data = 'fake.word()';
      }
      const np = cell(row, 'null_percentage');
      if (np !== null && isNumericString(np)) {
        const v = Number(np);
        if (v >= 0 && v <= 1) col.null_percentage = v;
      }
      const desc = cell(row, 'description');
      if (desc !== null && !isNumericString(desc) && desc.trim()) col.description = desc.trim();
      columns.push(col);
    }
    writeFileSync(target, dumpYaml(yamlStruct), 'utf-8');
    return target;
  }
}

function isNumericString(s: string): boolean {
  return /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(s);
}
function csvScalar(s: string | null): unknown {
  if (s === null) return null;
  return isNumericString(s) ? Number(s) : s;
}

/** Minimal RFC-4180 CSV parser. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** json.dumps(obj, indent=n) compatible serializer (", " / ": " separators, ASCII escaping). */
export function pyJsonDumps(value: unknown, indent: number | null = null): string {
  const esc = (s: string) =>
    '"' +
    s.replace(/[\\"\u0000-\u001f\u007f-\uffff]/g, (c) => {
      switch (c) {
        case '"':
          return '\\"';
        case '\\':
          return '\\\\';
        case '\n':
          return '\\n';
        case '\r':
          return '\\r';
        case '\t':
          return '\\t';
        case '\b':
          return '\\b';
        case '\f':
          return '\\f';
        default:
          return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
      }
    }) +
    '"';
  const num = (n: number) => {
    if (Number.isInteger(n) && !Object.is(n, -0)) return String(n);
    if (Number.isNaN(n)) return 'NaN';
    if (!Number.isFinite(n)) return n > 0 ? 'Infinity' : '-Infinity';
    const r = String(n);
    if (/e/.test(r)) return r.replace(/e([+-])(\d)$/, 'e$10$2');
    return r;
  };
  const rec = (v: unknown, level: number): string => {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'number') return num(v);
    if (typeof v === 'string') return esc(v);
    if (v instanceof Date) return esc(v.toISOString());
    const pad = indent === null ? '' : '\n' + ' '.repeat(indent * (level + 1));
    const end = indent === null ? '' : '\n' + ' '.repeat(indent * level);
    const sep = indent === null ? ', ' : ',';
    if (Array.isArray(v)) {
      if (!v.length) return '[]';
      return '[' + v.map((x) => pad + rec(x, level + 1)).join(sep) + end + ']';
    }
    if (typeof v === 'object') {
      const entries = Object.entries(v as object);
      if (!entries.length) return '{}';
      return '{' + entries.map(([k, x]) => pad + esc(k) + ': ' + rec(x, level + 1)).join(sep) + end + '}';
    }
    return esc(String(v));
  };
  return rec(value, 0);
}

export { existsSync };
