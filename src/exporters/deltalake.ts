/**
 * Delta Lake writer (overwrite mode), equivalent to
 * `deltalake.write_deltalake(path, df, mode="overwrite")`.
 * Writes a parquet part file plus a JSON commit in `_delta_log/`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Frame, isNA } from '../frame.js';
import { type ParquetSpec, frameToParquet } from './parquet.js';

function deltaType(spec: ParquetSpec): string {
  switch (spec.kind) {
    case 'int':
      if (spec.bits === 8) return spec.signed ? 'byte' : 'short';
      if (spec.bits === 16) return spec.signed ? 'short' : 'integer';
      if (spec.bits === 32) return spec.signed ? 'integer' : 'long';
      return 'long';
    case 'float':
      return spec.bits === 64 ? 'double' : 'float';
    case 'bool':
      return 'boolean';
    case 'date':
      return 'date';
    case 'timestamp':
      return 'timestamp_ntz';
    case 'decimal':
      return `decimal(${spec.precision},${spec.scale})`;
    case 'binary':
      return 'binary';
    case 'time':
      return 'long';
    default:
      return 'string';
  }
}

interface LogState {
  version: number;
  files: Set<string>;
}

function readLog(logDir: string): LogState {
  const state: LogState = { version: -1, files: new Set() };
  if (!existsSync(logDir)) return state;
  const commits = readdirSync(logDir)
    .filter((f) => /^\d{20}\.json$/.test(f))
    .sort();
  for (const c of commits) {
    state.version = Math.max(state.version, Number(c.slice(0, 20)));
    for (const line of readFileSync(path.join(logDir, c), 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      const action = JSON.parse(line);
      if (action.add) state.files.add(action.add.path);
      if (action.remove) state.files.delete(action.remove.path);
    }
  }
  return state;
}

export function writeDeltaLake(frame: Frame, tablePath: string): void {
  mkdirSync(tablePath, { recursive: true });
  const logDir = path.join(tablePath, '_delta_log');
  const state = readLog(logDir);
  mkdirSync(logDir, { recursive: true });

  const built = frameToParquet(frame, { timestampMicros: true });
  const fileName = `part-00001-${randomUUID()}-c000.snappy.parquet`;
  const bytes = new Uint8Array(built.buffer);
  writeFileSync(path.join(tablePath, fileName), bytes);

  const now = Date.now();
  const hasNtz = built.specs.some((s) => s.spec.kind === 'timestamp');
  const schema = {
    type: 'struct',
    fields: built.specs.map((s) => ({ name: s.name, type: deltaType(s.spec), nullable: true, metadata: {} })),
  };
  const nullCount: Record<string, number> = {};
  for (const c of frame.columns) nullCount[c.name] = c.values.filter(isNA).length;
  const stats = JSON.stringify({ numRecords: frame.rowCount, minValues: {}, maxValues: {}, nullCount });

  const actions: unknown[] = [];
  const version = state.version + 1;
  actions.push({
    protocol: hasNtz
      ? { minReaderVersion: 3, minWriterVersion: 7, readerFeatures: ['timestampNtz'], writerFeatures: ['timestampNtz'] }
      : { minReaderVersion: 1, minWriterVersion: 2 },
  });
  actions.push({
    metaData: {
      id: randomUUID(),
      name: null,
      description: null,
      format: { provider: 'parquet', options: {} },
      schemaString: JSON.stringify(schema),
      partitionColumns: [],
      createdTime: now,
      configuration: {},
    },
  });
  for (const f of state.files) {
    actions.push({ remove: { path: f, deletionTimestamp: now, dataChange: true, extendedFileMetadata: false, partitionValues: {} } });
  }
  actions.push({
    add: {
      path: fileName,
      partitionValues: {},
      size: statSync(path.join(tablePath, fileName)).size,
      modificationTime: now,
      dataChange: true,
      stats,
    },
  });
  actions.push({
    commitInfo: {
      timestamp: now,
      operation: version === 0 ? 'CREATE TABLE' : 'WRITE',
      operationParameters: { mode: 'Overwrite' },
      clientVersion: 'tablefaker-js',
    },
  });
  writeFileSync(path.join(logDir, `${String(version).padStart(20, '0')}.json`), actions.map((a) => JSON.stringify(a)).join('\n') + '\n');
}
