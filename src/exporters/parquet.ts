/** Parquet writer with pyarrow-compatible type mapping and `parquet_type` overrides. */
import { ByteWriter, parquetWrite } from 'hyparquet-writer';
import { PyDate, PyDateTime, PyTime, fromIsoFormat } from '../python/modules/datetime.js';
import { PyDict, PySet, pyStr } from '../python/values.js';
import { type Column, type Frame, cellStr, isNA } from '../frame.js';

type SchemaElement = Record<string, unknown> & { name: string };

/** A parsed `parquet_type`. */
export type ParquetSpec =
  | { kind: 'int'; bits: 8 | 16 | 32 | 64; signed: boolean }
  | { kind: 'float'; bits: 16 | 32 | 64 }
  | { kind: 'string' }
  | { kind: 'binary' }
  | { kind: 'bool' }
  | { kind: 'date' }
  | { kind: 'time'; unit: 's' | 'ms' | 'us' | 'ns' }
  | { kind: 'timestamp'; unit: 's' | 'ms' | 'us' | 'ns' }
  | { kind: 'decimal'; precision: number; scale: number }
  | { kind: 'json' };

const SIMPLE: Record<string, ParquetSpec> = {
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

export const SUPPORTED_PARQUET_TYPES = Object.keys(SIMPLE);

/** Parse a `parquet_type` string (e.g. int32, timestamp[us], decimal128(10, 2)). */
export function parseParquetType(typeStr: string): ParquetSpec {
  const t = String(typeStr).trim();
  if (t in SIMPLE) return SIMPLE[t];
  const m = /^decimal128\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(t);
  if (m) return { kind: 'decimal', precision: Number(m[1]), scale: Number(m[2]) };
  throw new Error(`Unknown parquet_type '${t}'. Supported types: [${SUPPORTED_PARQUET_TYPES.map((k) => `'${k}'`).join(', ')}] and decimal128(precision, scale)`);
}

const EPOCH_ORD = 719163;

function inferSpec(col: Column): ParquetSpec {
  const d = col.dtype;
  const m = /^(U?)[Ii]nt(8|16|32|64)?$/.exec(d) ?? /^(u?)int(8|16|32|64)?$/.exec(d);
  if (m) return { kind: 'int', bits: Number(m[2] ?? 64) as 8 | 16 | 32 | 64, signed: !m[1] };
  if (/^[Ff]loat32$/.test(d)) return { kind: 'float', bits: 32 };
  if (/^([Ff]loat(64|16)?|double)$/.test(d)) return { kind: 'float', bits: 64 };
  if (d === 'boolean' || d === 'bool') return { kind: 'bool' };
  if (d === 'string') return { kind: 'string' };
  if (d.startsWith('datetime64')) return { kind: 'timestamp', unit: 'ns' };
  // object / category: infer from values like pyarrow
  const present = col.values.filter((v) => !isNA(v));
  if (!present.length) return { kind: 'string' };
  if (present.every((v) => typeof v === 'string')) return { kind: 'string' };
  if (present.every((v) => typeof v === 'boolean')) return { kind: 'bool' };
  if (present.every((v) => typeof v === 'number' || typeof v === 'bigint')) {
    return present.every((v) => typeof v === 'bigint' || Number.isInteger(v)) ? { kind: 'int', bits: 64, signed: true } : { kind: 'float', bits: 64 };
  }
  if (present.every((v) => v instanceof PyDateTime)) return { kind: 'timestamp', unit: 'us' };
  if (present.every((v) => v instanceof PyDate)) return { kind: 'date' };
  if (present.every((v) => v instanceof PyTime)) return { kind: 'time', unit: 'us' };
  if (present.every((v) => v instanceof Uint8Array)) return { kind: 'binary' };
  if (present.every((v) => Array.isArray(v) || v instanceof PyDict || v instanceof PySet || (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype))) return { kind: 'json' };
  return { kind: 'string' };
}

function decimalByteLength(precision: number): number {
  // smallest n with 2^(8n-1) > 10^precision
  let n = 1;
  while (2n ** BigInt(8 * n - 1) <= 10n ** BigInt(precision)) n++;
  return n;
}

function schemaElement(name: string, spec: ParquetSpec): SchemaElement {
  const base = { name, repetition_type: 'OPTIONAL' };
  switch (spec.kind) {
    case 'int': {
      if (spec.bits === 64) {
        return spec.signed
          ? { ...base, type: 'INT64' }
          : { ...base, type: 'INT64', converted_type: 'UINT_64', logical_type: { type: 'INTEGER', bitWidth: 64, isSigned: false } };
      }
      if (spec.bits === 32 && spec.signed) return { ...base, type: 'INT32' };
      return {
        ...base,
        type: 'INT32',
        converted_type: `${spec.signed ? 'INT' : 'UINT'}_${spec.bits}`,
        logical_type: { type: 'INTEGER', bitWidth: spec.bits, isSigned: spec.signed },
      };
    }
    case 'float':
      if (spec.bits === 16) return { ...base, type: 'FIXED_LEN_BYTE_ARRAY', type_length: 2, logical_type: { type: 'FLOAT16' } };
      return { ...base, type: spec.bits === 32 ? 'FLOAT' : 'DOUBLE' };
    case 'string':
      return { ...base, type: 'BYTE_ARRAY', converted_type: 'UTF8', logical_type: { type: 'STRING' } };
    case 'json':
      return { ...base, type: 'BYTE_ARRAY', converted_type: 'UTF8', logical_type: { type: 'STRING' } };
    case 'binary':
      return { ...base, type: 'BYTE_ARRAY' };
    case 'bool':
      return { ...base, type: 'BOOLEAN' };
    case 'date':
      return { ...base, type: 'INT32', converted_type: 'DATE', logical_type: { type: 'DATE' } };
    case 'time':
      if (spec.unit === 's' || spec.unit === 'ms')
        return { ...base, type: 'INT32', converted_type: 'TIME_MILLIS', logical_type: { type: 'TIME', isAdjustedToUTC: false, unit: 'MILLIS' } };
      if (spec.unit === 'us')
        return { ...base, type: 'INT64', converted_type: 'TIME_MICROS', logical_type: { type: 'TIME', isAdjustedToUTC: false, unit: 'MICROS' } };
      return { ...base, type: 'INT64', logical_type: { type: 'TIME', isAdjustedToUTC: false, unit: 'NANOS' } };
    case 'timestamp': {
      const unit = spec.unit === 's' || spec.unit === 'ms' ? 'MILLIS' : spec.unit === 'us' ? 'MICROS' : 'NANOS';
      return { ...base, type: 'INT64', logical_type: { type: 'TIMESTAMP', isAdjustedToUTC: false, unit } };
    }
    case 'decimal':
      return {
        ...base,
        type: 'FIXED_LEN_BYTE_ARRAY',
        type_length: decimalByteLength(spec.precision),
        converted_type: 'DECIMAL',
        precision: spec.precision,
        scale: spec.scale,
        logical_type: { type: 'DECIMAL', precision: spec.precision, scale: spec.scale },
      };
  }
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') {
    const n = Number(v.trim());
    if (Number.isNaN(n)) throw new Error(`Failed to parse string: '${v}' as a number`);
    return n;
  }
  if (v instanceof PyDateTime) return wallMicros(v) / 1e6;
  throw new Error(`Unsupported cast from ${pyStr(v)} to number`);
}

function wallMicros(d: PyDateTime): number {
  return (d.ordinal() - EPOCH_ORD) * 86_400_000_000 + ((d.hour * 60 + d.minute) * 60 + d.second) * 1_000_000 + d.microsecond;
}

function toDateTime(v: unknown): PyDateTime {
  if (v instanceof PyDateTime) return v.tzinfo ? PyDateTime.fromEpochMicros(v.epochMicros()) : v;
  if (v instanceof PyDate) return new PyDateTime(v.year, v.month, v.day);
  if (typeof v === 'string') {
    const d = fromIsoFormat(v.trim().replace(' ', 'T'), 'datetime');
    if (d instanceof PyDateTime) return d;
  }
  if (typeof v === 'number') return PyDateTime.fromEpochMicros(Math.trunc(v * 1e6));
  throw new Error(`Unsupported cast to timestamp: ${pyStr(v)}`);
}

function toTimeMicros(v: unknown): number {
  if (v instanceof PyTime) return ((v.hour * 60 + v.minute) * 60 + v.second) * 1_000_000 + v.microsecond;
  if (v instanceof PyDateTime) return ((v.hour * 60 + v.minute) * 60 + v.second) * 1_000_000 + v.microsecond;
  if (typeof v === 'string') {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/.exec(v.trim());
    if (!m) throw new Error(`Failed to parse string: '${v}' as a time`);
    const frac = (m[4] ?? '').padEnd(6, '0').slice(0, 6);
    return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3] ?? 0)) * 1_000_000 + Number(frac || 0);
  }
  throw new Error(`Unsupported cast to time: ${pyStr(v)}`);
}

function convertValue(v: unknown, spec: ParquetSpec, dtype: string): unknown {
  if (isNA(v)) return null;
  switch (spec.kind) {
    case 'int': {
      const n = Math.trunc(toNum(v));
      return spec.bits === 64 ? BigInt(n) : n;
    }
    case 'float':
      return toNum(v);
    case 'bool':
      return typeof v === 'boolean' ? v : Boolean(toNum(v));
    case 'string':
      return typeof v === 'string' ? v : v instanceof PyDateTime ? v.__str__() : cellStr(v, dtype);
    case 'json':
      return JSON.stringify(toPlain(v));
    case 'binary':
      return v instanceof Uint8Array ? v : new TextEncoder().encode(typeof v === 'string' ? v : pyStr(v));
    case 'date': {
      if (v instanceof PyDate) return v.ordinal() - EPOCH_ORD;
      if (typeof v === 'string') return (fromIsoFormat(v.trim().slice(0, 10), 'date') as PyDate).ordinal() - EPOCH_ORD;
      return toDateTime(v).ordinal() - EPOCH_ORD;
    }
    case 'time': {
      const us = toTimeMicros(v);
      if (spec.unit === 's') return Math.floor(us / 1_000_000) * 1000;
      if (spec.unit === 'ms') return Math.floor(us / 1000);
      if (spec.unit === 'us') return BigInt(us);
      return BigInt(us) * 1000n;
    }
    case 'timestamp': {
      const us = wallMicros(toDateTime(v));
      if (spec.unit === 's') return BigInt(Math.floor(us / 1_000_000)) * 1000n;
      if (spec.unit === 'ms') return BigInt(Math.floor(us / 1000));
      if (spec.unit === 'us') return BigInt(us);
      return BigInt(us) * 1000n;
    }
    case 'decimal': {
      const n = toNum(v);
      const s = n.toFixed(spec.scale);
      return BigInt(s.replace('.', ''));
    }
  }
}

function toPlain(v: unknown): unknown {
  if (v instanceof PyDict) return Object.fromEntries(v.entries().map(([k, x]) => [pyStr(k), toPlain(x)]));
  if (v instanceof PySet) return [...v].map(toPlain);
  if (Array.isArray(v)) return v.map(toPlain);
  if (v instanceof PyDate) return v.__str__();
  return v;
}

export interface ParquetBuildOptions {
  /** force timestamps to microseconds (Delta Lake) */
  timestampMicros?: boolean;
}

export interface ParquetBuild {
  buffer: ArrayBuffer;
  specs: Array<{ name: string; spec: ParquetSpec }>;
}

export function frameToParquet(frame: Frame, opts: ParquetBuildOptions = {}): ParquetBuild {
  const overrides = frame.parquetSchema ?? {};
  const specs = frame.columns.map((c) => {
    let spec = c.name in overrides ? parseParquetType(overrides[c.name]) : inferSpec(c);
    if (opts.timestampMicros && spec.kind === 'timestamp') spec = { kind: 'timestamp', unit: 'us' };
    return { name: c.name, spec };
  });
  const schema: SchemaElement[] = [{ name: 'schema', num_children: frame.columns.length }, ...specs.map((s) => schemaElement(s.name, s.spec))];
  const columnData = frame.columns.map((c, i) => ({
    name: c.name,
    data: c.values.map((v) => convertValue(v, specs[i].spec, c.dtype)),
  }));
  const writer = new ByteWriter();
  parquetWrite({ writer, columnData, schema, createdBy: 'tablefaker-js' } as never);
  return { buffer: writer.getBuffer(), specs };
}
