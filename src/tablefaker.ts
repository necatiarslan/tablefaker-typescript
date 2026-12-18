/** Core generation engine (port of tablefaker/tablefaker.py). */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { Config, type ColumnConfig, type ConfigSource, type TableConfig } from './config.js';
import { exportFrame } from './exporters/index.js';
import { PyFaker } from './faker/pyFaker.js';
import { type Frame, type Row, astype, convertDtypes, frameFromRows, frameToRecords, setNulls } from './frame.js';
import { ModuleResolver, PluginManager } from './pluginLoader.js';
import { createStdlib, type Stdlib } from './python/builtins.js';
import { Interpreter } from './python/interpreter.js';
import { createDatetimeModule } from './python/modules/datetime.js';
import { PyRandom } from './python/modules/random.js';
import { PY_NAME, PyDict, PyException, PyRange, PySet, floatRepr, makeKwargs, pyStr, pyfn, strRepr } from './python/values.js';
import * as util from './util.js';

export type FileType = 'csv' | 'json' | 'excel' | 'parquet' | 'deltalake' | 'sql';
export const FILE_TYPES: FileType[] = ['csv', 'json', 'excel', 'parquet', 'deltalake', 'sql'];

export interface GenerateOptions {
  /** Random seed; overrides `config.seed`. */
  seed?: number | null;
  /** Override `config.infer_entity_attrs_by_name` (accepts 'true'/'false'). */
  inferAttrs?: boolean | string | null;
  /** Extra functions available in expressions, keyed by function name. */
  customFunction?: Function | Function[] | Record<string, Function>;
  /** Faker providers: objects/classes whose methods become `fake.<method>()`. */
  fakeProvider?: unknown | unknown[];
}

type ExprFn = () => unknown;

/** Python source text of a YAML `data` value (str(data) in Python). */
export function pySourceOf(data: unknown, nested = false): string {
  if (data === null || data === undefined) return 'None';
  if (data === true) return 'True';
  if (data === false) return 'False';
  if (typeof data === 'number') return Number.isInteger(data) ? String(data) : floatRepr(data);
  if (typeof data === 'bigint') return data.toString();
  if (typeof data === 'string') return nested ? strRepr(data) : data;
  if (data instanceof Date) return data.toISOString().slice(0, 10);
  if (Array.isArray(data)) return '[' + data.map((d) => pySourceOf(d, true)).join(', ') + ']';
  if (typeof data === 'object') return '{' + Object.entries(data as object).map(([k, v]) => `${strRepr(k)}: ${pySourceOf(v, true)}`).join(', ') + '}';
  return String(data);
}

function errorText(e: unknown): string {
  if (e instanceof PyException) return e.message;
  return e instanceof Error ? e.message : String(e);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Parse the `foreign_key("t", "c")` arguments the way Python's literal_eval would. */
function parseFkArgs(cmd: string): [string, string] | null {
  const idx = cmd.indexOf('foreign_key(');
  const end = cmd.indexOf(')', idx);
  if (end === -1) return null;
  const args = cmd.slice(idx + 'foreign_key('.length, end);
  const m = /^\s*(["'])(.*?)\1\s*,\s*(["'])(.*?)\3\s*,?\s*$/s.exec(args);
  return m ? [m[2], m[4]] : null;
}

export class TableFaker {
  primaryKeyCache: Map<string, Map<string, unknown[]>> = new Map();
  primaryKeySeed: number | null = null;
  parentRows: Map<string, PyDict> = new Map();
  fakeByLocale: Map<string, PyFaker> = new Map();
  generatedRows: Record<string, Row[]> = {};
  uniqueFkUsed: Map<string, PySet> = new Map();
  private currentRow: Row | null = null;
  private currentChildTable: string | null = null;
  private fakerSeed: unknown = null;
  readonly stdlib: Stdlib;
  /** numpy.random stand-in (null index selection) */
  readonly npRandom = new PyRandom();
  private startTime = Date.now();
  private startCpu = process.cpuUsage();
  private resolvers = new Map<string, ModuleResolver>();

  constructor() {
    this.stdlib = createStdlib();
  }

  resetStartTime(): void {
    this.startTime = Date.now();
    this.startCpu = process.cpuUsage();
  }

  printSysStats(): void {
    util.printSysStats(this.startTime, this.startCpu);
  }

  /** Seed python `random`, numpy and Faker for determinism. */
  applySeed(seed: unknown): void {
    if (seed === null || seed === undefined) return;
    this.stdlib.random.seed(seed);
    this.npRandom.seed(seed);
    this.fakerSeed = seed;
    for (const f of this.fakeByLocale.values()) f.seed(seed);
  }

  getFake(locale: unknown): PyFaker {
    const key = locale === null || locale === undefined ? '' : String(locale);
    let f = this.fakeByLocale.get(key);
    if (!f) {
      f = new PyFaker(locale ?? undefined);
      if (this.fakerSeed !== null) f.seed(this.fakerSeed);
      this.fakeByLocale.set(key, f);
    }
    return f;
  }

  stableSeed(...parts: unknown[]): number {
    const key = parts.map((p) => pyStr(p)).join('|');
    return createHash('md5').update(key, 'utf-8').digest().readUInt32LE(0);
  }

  copyFromFk = pyfn('copy_from_fk', ['parent_table', 'fk_col', 'parent_attr'], ({ parent_table, fk_col, parent_attr }) => {
    if (this.currentRow === null) throw new PyException('TypeError', "'NoneType' object is not subscriptable");
    if (!(fk_col in this.currentRow)) throw new PyException('KeyError', strRepr(String(fk_col)), [fk_col]);
    const fkVal = this.currentRow[fk_col];
    const table = this.parentRows.get(parent_table);
    const row = table?.getOr(fkVal, undefined) as Row | undefined;
    if (!row || !Object.prototype.hasOwnProperty.call(row, parent_attr)) {
      throw new Error(`Missing parent row for ${parent_table}.${parent_attr} with key=${pyStr(fkVal)}`);
    }
    return row[parent_attr];
  });

  foreignKey = pyfn(
    'foreign_key',
    ['table_name', 'column_name', ['distribution', 'uniform'], ['param', null], ['parent_attr', null], ['weights', null], ['is_unique', false]],
    ({ table_name, column_name, distribution, param, parent_attr, weights, is_unique }) => {
      const tableCache = this.primaryKeyCache.get(table_name);
      if (!tableCache) throw new Error(`Table ${table_name} not found while looking for primary key`);
      const all = tableCache.get(column_name);
      if (!all) throw new Error(`Column ${column_name} not found in table ${table_name} while looking for primary key`);

      let pkValues = all;
      let used: PySet | undefined;
      if (is_unique) {
        const key = `${this.currentChildTable}\u0000${table_name}\u0000${column_name}`;
        used = this.uniqueFkUsed.get(key);
        if (!used) {
          used = new PySet();
          this.uniqueFkUsed.set(key, used);
        }
        const u = used;
        pkValues = pkValues.filter((v) => !u.has(v));
        if (pkValues.length === 0) {
          throw new Error(
            `All primary key values in ${table_name}.${column_name} have been used. Child table has more rows than available unique parent keys.`,
          );
        }
      }
      const n = pkValues.length;
      if (n === 0) throw new Error(`No keys in ${table_name}.${column_name}`);

      const seed = this.stableSeed(this.primaryKeySeed, table_name, column_name, distribution, param, parent_attr, is_unique);
      const rnd = new PyRandom(seed);
      let selected: unknown;
      const pickWeighted = (w: number[]) => {
        const total = w.reduce((a, b) => a + b, 0);
        const r = rnd.random() * total;
        let cum = 0;
        let sel = pkValues[n - 1];
        for (let i = 0; i < w.length; i++) {
          cum += w[i];
          if (r <= cum) {
            sel = pkValues[i];
            break;
          }
        }
        return sel;
      };
      if (distribution === 'uniform') {
        selected = pkValues[rnd.randrange(n)];
      } else if (distribution === 'zipf') {
        const a = param !== null && param !== undefined ? Number(param) : 1.2;
        selected = pickWeighted(Array.from({ length: n }, (_x, i) => 1 / (i + 1) ** a));
      } else if (distribution === 'weighted_parent') {
        if (parent_attr === null || parent_attr === undefined || weights === null || weights === undefined) {
          throw new Error('weighted_parent requires parent_attr and weights');
        }
        const parentMap = this.parentRows.get(table_name);
        const mapped = pkValues.map((pk) => {
          const row = parentMap?.getOr(pk, undefined) as Row | undefined;
          const val = row === undefined ? null : (row[parent_attr] ?? null);
          const k = pyStr(val);
          const w = weights instanceof PyDict ? weights.getOr(k, 1.0) : Object.prototype.hasOwnProperty.call(weights, k) ? (weights as any)[k] : 1.0;
          return Number(w);
        });
        selected = pickWeighted(mapped);
      } else {
        throw new Error(`Unknown distribution ${distribution}`);
      }
      if (used) used.add(selected);
      return selected;
    },
  );

  private resolverFor(configurator: Config): ModuleResolver {
    const dir = configurator.filePath ? path.dirname(configurator.filePath) : '';
    let r = this.resolvers.get(dir);
    if (!r) {
      r = new ModuleResolver({ stdlib: this.stdlib, searchPaths: dir ? [dir] : [] });
      this.resolvers.set(dir, r);
    }
    return r;
  }

  // -------------------------------------------------------------------------
  // public API
  // -------------------------------------------------------------------------

  toTarget(
    fileType: FileType | string,
    configSource: ConfigSource,
    targetFilePath: string | null = null,
    tableName: string | null = null,
    options: GenerateOptions = {},
  ): Record<string, string> {
    const target = targetFilePath ?? '.';
    if (!FILE_TYPES.includes(fileType as FileType)) throw new Error(`Wrong file_type = ${fileType}`);
    const result: Record<string, string> = {};
    const configurator = new Config(configSource);

    let seed = options.seed;
    if (seed === null || seed === undefined) seed = configurator.config.config?.seed ?? null;
    this.applySeed(seed);

    if (options.inferAttrs !== null && options.inferAttrs !== undefined) {
      const infer = typeof options.inferAttrs === 'string' ? options.inferAttrs.toLowerCase() === 'true' : Boolean(options.inferAttrs);
      configurator.config.config = { ...(configurator.config.config ?? {}), infer_entity_attrs_by_name: infer };
    }

    for (const table of configurator.config.tables) {
      if (tableName !== null && table.table_name !== tableName) continue;
      const rowCount = table.row_count ?? 10;
      const exportFileCount = table.export_file_count ?? 1;
      let exportFileRowCount = table.export_file_row_count ?? Number.MAX_SAFE_INTEGER;
      if (exportFileCount > 1) exportFileRowCount = Math.ceil(rowCount / exportFileCount);
      const key = tableName ?? table.table_name;

      if (isDir(target) || fileType === 'deltalake') {
        let filePath: string;
        let exportBaseName: string | null;
        const normalized = path.normalize(target);
        const parent = path.dirname(normalized);
        if (fileType === 'deltalake' && table.table_name === tableName && !existsSync(target) && (parent === '.' || existsSync(parent + '/'))) {
          filePath = target.replace(/\/+$/, '');
          exportBaseName = null;
        } else {
          const custom = table.export_file_name;
          exportBaseName = custom || table.table_name;
          const fileName = custom ? exportBaseName + util.getFileExtension(fileType) : util.getTempFilename(exportBaseName) + util.getFileExtension(fileType);
          filePath = path.join(target, fileName);
        }
        this.toTargetFile(fileType as FileType, filePath, key, options, result, configurator, table, exportFileRowCount, rowCount, exportBaseName);
        result[key] = filePath;
      } else {
        const exportBaseName = table.export_file_name || table.table_name;
        this.toTargetFile(fileType as FileType, target, key, options, result, configurator, table, exportFileRowCount, rowCount, exportBaseName);
        break;
      }
    }
    return result;
  }

  /** Generate tables in memory (pandas DataFrames in Python). */
  toFrames(configSource: ConfigSource, tableName: string | null = null, options: GenerateOptions = {}): Record<string, Frame> {
    const result: Record<string, Frame> = {};
    const configurator = new Config(configSource);
    let seed = options.seed;
    if (seed === null || seed === undefined) seed = configurator.config.config?.seed ?? null;
    this.applySeed(seed);
    if (options.inferAttrs !== null && options.inferAttrs !== undefined) {
      const infer = typeof options.inferAttrs === 'string' ? options.inferAttrs.toLowerCase() === 'true' : Boolean(options.inferAttrs);
      configurator.config.config = { ...(configurator.config.config ?? {}), infer_entity_attrs_by_name: infer };
    }
    for (const table of configurator.config.tables) {
      if (tableName !== null && table.table_name !== tableName) continue;
      this.resetStartTime();
      const frame = this.generateTable(table, configurator, 0, Number.MAX_SAFE_INTEGER, options);
      this.printSysStats();
      result[table.table_name] = frame;
    }
    return result;
  }

  /** Generate tables in memory as arrays of plain JS records (to_pandas in Python). */
  toRecords(configSource: ConfigSource, tableName: string | null = null, options: GenerateOptions = {}): Record<string, Row[]> {
    const frames = this.toFrames(configSource, tableName, options);
    return Object.fromEntries(Object.entries(frames).map(([k, f]) => [k, frameToRecords(f)]));
  }

  private toTargetFile(
    fileType: FileType,
    targetFilePath: string,
    tableName: string,
    options: GenerateOptions,
    result: Record<string, string>,
    configurator: Config,
    table: TableConfig,
    exportFileRowCount: number,
    rowCount: number,
    exportBaseName: string | null,
  ): void {
    let internalRowId = 0;
    const fileCount = Math.ceil(rowCount / exportFileRowCount);
    let exported = 0;
    for (let i = 0; i < fileCount; i++) {
      const internalRowCount = Math.min(exportFileRowCount, rowCount - exported);
      this.resetStartTime();
      const frame = this.generateTable(table, configurator, internalRowId, internalRowCount, options);
      const filePath =
        fileCount > 1 ? path.join(path.dirname(targetFilePath), `${exportBaseName}_${i + 1}${util.getFileExtension(fileType)}`) : targetFilePath;
      exportFrame(frame, fileType, filePath);
      util.log(`data is exported to ${filePath}`, util.FOREGROUND_COLOR.GREEN);
      this.printSysStats();
      result[tableName] = filePath;
      internalRowId += internalRowCount;
      exported += internalRowCount;
    }
  }

  generateTable(
    table: TableConfig,
    configurator: Config,
    internalStartRowId = 0,
    internalRowCount = Number.MAX_SAFE_INTEGER,
    options: GenerateOptions = {},
  ): Frame {
    const cfg = configurator.config.config ?? {};
    const locale = 'locale' in cfg ? cfg.locale : null;
    const fake = this.getFake(locale);
    const resolver = this.resolverFor(configurator);
    const plugins = new PluginManager(configurator.getPythonImport(), resolver);

    for (const [moduleName, className] of configurator.getCommunityProviders()) {
      try {
        const mod = resolver.importModule(moduleName) as any;
        const cls = mod?.[className] ?? mod?.default?.[className];
        if (cls === undefined) throw new PyException('AttributeError', `module '${moduleName}' has no attribute '${className}'`);
        fake.add_provider(cls);
      } catch (e) {
        throw new Error(`Failed to load community provider ${moduleName}.${className}: ${errorText(e)}`);
      }
    }
    if (options.fakeProvider !== undefined && options.fakeProvider !== null) {
      for (const p of Array.isArray(options.fakeProvider) ? options.fakeProvider : [options.fakeProvider]) fake.add_provider(p);
    }

    const dt = createDatetimeModule();
    const baseLocals: Record<string, unknown> = {
      random: this.stdlib.random,
      datetime: dt.datetime,
      date: dt.date,
      timedelta: dt.timedelta,
      time: dt.time,
      timezone: dt.timezone,
      tzinfo: dt.tzinfo,
      UTC: dt.UTC,
      MINYEAR: dt.MINYEAR,
      MAXYEAR: dt.MAXYEAR,
      math: this.stdlib.get('math'),
      string: this.stdlib.get('string'),
      fake,
      result: [],
      foreign_key: this.foreignKey,
      copy_from_fk: this.copyFromFk,
    };
    const getTable = (name: string) => this.generatedRows[name] ?? [];
    (getTable as any)[PY_NAME] = 'get_table';
    const variables = plugins.makeEvalLocals(baseLocals, getTable);

    const cf = options.customFunction;
    if (cf) {
      if (typeof cf === 'function') variables[(cf as any)[PY_NAME] ?? cf.name] = cf;
      else if (Array.isArray(cf)) for (const f of cf) variables[(f as any)[PY_NAME] ?? f.name] = f;
      else Object.assign(variables, cf);
    }

    const tableName = table.table_name;
    let rowCount = table.row_count ?? 10;
    rowCount = Math.min(rowCount, internalRowCount);
    const startRowId = (table.start_row_id ?? 1) + internalStartRowId;
    const columns: ColumnConfig[] = table.columns;

    for (const col of columns) {
      if (col.is_primary_key && 'null_percentage' in col) throw new Error(`Primary key column ${col.column_name} cannot have null_percentage`);
    }

    if (cfg.infer_entity_attrs_by_name) {
      const fkSources: Record<string, [string, string]> = {};
      for (const c of columns) {
        const cmd = pySourceOf(c.data);
        if (cmd.includes('foreign_key(')) {
          const parsed = parseFkArgs(cmd);
          if (parsed) fkSources[c.column_name] = parsed;
        }
      }
      for (const c of columns) {
        if (c.data === null || c.data === undefined || c.data === 'auto') {
          const name = c.column_name;
          if (name.includes('_')) {
            const idx = name.indexOf('_');
            const prefix = name.slice(0, idx);
            const attr = name.slice(idx + 1);
            const fkCol = `${prefix}_id`;
            if (fkCol in fkSources) c.data = `copy_from_fk("${fkSources[fkCol][0]}","${fkCol}","${attr}")`;
          }
        }
      }
    }

    const globals = new Map<string, unknown>(Object.entries(variables));
    const interp = new Interpreter({ builtins: resolver.builtins, importModule: resolver.importModule, globals });
    const compiled = new Map<string, ExprFn>();
    for (const column of columns) {
      const command = column.data;
      const columnName = column.column_name;
      if (command === 'auto') {
        throw new Error(
          `Column '${columnName}' has data='auto' but could not be automatically inferred. Ensure infer_entity_attrs_by_name is enabled and the column follows naming conventions.`,
        );
      }
      if (typeof command === 'string' && command && command.includes('return ')) {
        const letters = this.stdlib.random.choices('abcdefghijklmnopqrstuvwxyz', makeKwargs({ k: 5 })) as string[];
        const funcName = 'func_' + letters.join('');
        const body = interp.compileFunctionBody(command, funcName);
        const fn = () => body();
        (fn as any)[PY_NAME] = funcName;
        globals.set(funcName, fn);
        compiled.set(columnName, body);
      } else {
        compiled.set(columnName, interp.compileExpression(pySourceOf(command)));
      }
    }

    const rows: Row[] = [];
    const pkCols = columns.filter((c) => c.is_primary_key).map((c) => c.column_name);
    this.generatedRows[tableName] = rows;
    this.currentChildTable = tableName;

    const phases = this.splitPhases(columns);
    for (let rowId = startRowId; rowId < startRowId + rowCount; rowId++) {
      util.progressBar(rowId - startRowId + 1, rowCount, `Table:${tableName}`);
      globals.set('row_id', rowId);
      this.primaryKeySeed = rowId;
      const newRow = this.generateFakeRow(tableName, phases, globals, compiled);
      rows.push(newRow);
      if (pkCols.length) {
        let parent = this.parentRows.get(tableName);
        if (!parent) {
          parent = new PyDict();
          this.parentRows.set(tableName, parent);
        }
        for (const pk of pkCols) parent.set(newRow[pk], newRow);
      }
    }

    const frame = frameFromRows(tableName, rows);
    frame.columns = frame.columns.map(convertDtypes);
    for (const column of columns) {
      const idx = frame.columns.findIndex((c) => c.name === column.column_name);
      if (idx < 0) throw new PyException('KeyError', strRepr(column.column_name));
      if ('type' in column && column.type !== undefined) {
        util.log(`Converting Column ${column.column_name} to ${column.type}`, util.FOREGROUND_COLOR.MAGENTA);
        frame.columns[idx] = astype(frame.columns[idx], String(column.type));
      }
      if ('null_percentage' in column) {
        const pct = util.parseNullPercentage(column.null_percentage);
        const numNulls = Math.trunc(rowCount * pct);
        if (numNulls > frame.rowCount) throw new PyException('ValueError', "Cannot take a larger sample than population when 'replace=False'");
        const indices = this.npRandom.sample(new PyRange(0, frame.rowCount, 1), numNulls) as number[];
        frame.columns[idx] = setNulls(frame.columns[idx], indices);
      }
    }
    const parquetSchema: Record<string, string> = {};
    for (const c of columns) if ('parquet_type' in c && c.parquet_type !== undefined) parquetSchema[c.column_name] = c.parquet_type;
    if (Object.keys(parquetSchema).length) frame.parquetSchema = parquetSchema;

    util.log(`${tableName} pandas dataframe created`, util.FOREGROUND_COLOR.GREEN);
    return frame;
  }

  /** Phase A: PKs, foreign keys and independent columns. Phase B: columns referencing other columns. */
  private splitPhases(columns: ColumnConfig[]): { a: ColumnConfig[]; b: ColumnConfig[] } {
    const names = columns.map((c) => c.column_name);
    const a: ColumnConfig[] = [];
    const b: ColumnConfig[] = [];
    for (const col of columns) {
      const expr = pySourceOf(col.data);
      const hasFk = expr.includes('foreign_key(');
      const isPk = Boolean(col.is_primary_key);
      let hasDeps = false;
      if (!hasFk && expr) hasDeps = names.some((n) => n !== col.column_name && expr.includes(n));
      if (isPk || hasFk || !hasDeps) a.push(col);
      else b.push(col);
    }
    return { a, b };
  }

  private generateFakeRow(
    tableName: string,
    phases: { a: ColumnConfig[]; b: ColumnConfig[] },
    globals: Map<string, unknown>,
    compiled: Map<string, ExprFn>,
  ): Row {
    const result: Row = {};
    const execCol = (col: ColumnConfig) => {
      const columnName = col.column_name;
      const command = col.data;
      globals.set('command', command);
      let value: unknown;
      try {
        value = compiled.get(columnName)!();
      } catch (e) {
        if (e instanceof PyException && e.isInstance('AttributeError')) {
          throw new Error(`Attribute can not be found. ${pySourceOf(command)} \n ${e.message}`);
        }
        if (e instanceof PyException && e.isInstance('NameError')) {
          throw new Error(`Function can not be found. ${pySourceOf(command)} \n ${e.message}`);
        }
        throw e;
      }
      globals.set('result', value);
      globals.set(columnName, value);
      result[columnName] = value;
      if (col.is_primary_key) {
        let t = this.primaryKeyCache.get(tableName);
        if (!t) {
          t = new Map();
          this.primaryKeyCache.set(tableName, t);
        }
        let list = t.get(columnName);
        if (!list) {
          list = [];
          t.set(columnName, list);
        }
        list.push(value);
      }
    };
    for (const col of phases.a) execCol(col);
    this.currentRow = result;
    try {
      for (const col of phases.b) execCol(col);
    } finally {
      this.currentRow = null;
    }
    return result;
  }
}


// ---------------------------------------------------------------------------
// module-level helpers mirroring the Python API
// ---------------------------------------------------------------------------

export function toRecords(configSource: ConfigSource, tableName: string | null = null, options: GenerateOptions = {}): Record<string, Row[]> {
  return new TableFaker().toRecords(configSource, tableName, options);
}
/** Alias of toRecords kept for parity with the Python API. */
export const toPandas = toRecords;

export function toFrames(configSource: ConfigSource, tableName: string | null = null, options: GenerateOptions = {}): Record<string, Frame> {
  return new TableFaker().toFrames(configSource, tableName, options);
}

export function toTarget(
  fileType: FileType | string,
  configSource: ConfigSource,
  targetFilePath: string | null = null,
  tableName: string | null = null,
  options: GenerateOptions = {},
): Record<string, string> {
  return new TableFaker().toTarget(fileType, configSource, targetFilePath, tableName, options);
}

const make =
  (fileType: FileType) =>
  (configSource: ConfigSource, targetFilePath: string | null = null, tableName: string | null = null, options: GenerateOptions = {}) =>
    new TableFaker().toTarget(fileType, configSource, targetFilePath, tableName, options);

export const toCsv = make('csv');
export const toJson = make('json');
export const toExcel = make('excel');
export const toParquet = make('parquet');
export const toDeltalake = make('deltalake');
export const toSql = make('sql');

export function yamlToJson(configSource: ConfigSource, targetFilePath: string | null = null): string {
  return new Config(configSource).toJson(targetFilePath);
}
export function avroToYaml(avroFilePath: string, targetFilePath: string | null = null): string {
  return Config.avroToYaml(avroFilePath, targetFilePath);
}
export function csvToYaml(csvFilePath: string, targetFilePath: string | null = null): string {
  return Config.csvToYaml(csvFilePath, targetFilePath);
}

