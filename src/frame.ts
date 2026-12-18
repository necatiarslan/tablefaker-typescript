/**
 * A tiny column store that mimics the parts of pandas used by tablefaker:
 * `DataFrame(rows).convert_dtypes()`, `astype(type)` and assigning None to
 * random cells (null_percentage). The dtype of each column drives how values
 * are written to CSV/JSON/SQL/Excel/Parquet, so every exporter sees the same typed data.
 */
import { PyDate, PyDateTime, PyTime, fromIsoFormat } from './python/modules/datetime.js';
import { PyDict, PyException, PySet, floatRepr, pyStr, toJs, typeError, valueError } from './python/values.js';

export type Row = Record<string, unknown>;

export interface Column {
  name: string;
  /** pandas dtype name: Int64, int32, Float64, float64, float32, boolean, bool, string, object, datetime64[ns], category ... */
  dtype: string;
  values: unknown[];
}

export interface Frame {
  name: string;
  columns: Column[];
  rowCount: number;
  /** column -> parquet_type from the config */
  parquetSchema?: Record<string, string>;
}

export const isNA = (v: unknown): boolean => v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v));

const NUMPY_INT = /^u?int(8|16|32|64)?$/;
const NULLABLE_INT = /^U?Int(8|16|32|64)$/;

export function isIntDtype(d: string): boolean {
  return NUMPY_INT.test(d) || NULLABLE_INT.test(d);
}
export function isFloatDtype(d: string): boolean {
  return /^(Float(32|64)|float(16|32|64)?|double)$/.test(d);
}
export function isDatetimeDtype(d: string): boolean {
  return d.startsWith('datetime64');
}

/** Build a frame from row dicts (column order = key order of the rows). */
export function frameFromRows(name: string, rows: Row[]): Frame {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        names.push(k);
      }
    }
  }
  const columns = names.map((n) => ({ name: n, dtype: 'object', values: rows.map((r) => (n in r ? r[n] : null)) }));
  return { name, columns, rowCount: rows.length };
}

// ---------------------------------------------------------------------------
// convert_dtypes
// ---------------------------------------------------------------------------

export function convertDtypes(col: Column): Column {
  const vals = col.values.map((v) => (typeof v === 'number' && Number.isNaN(v) ? null : v));
  const present = vals.filter((v) => !isNA(v));
  if (!present.length) return { ...col, dtype: 'Int64', values: vals.map(() => null) };
  if (present.every((v) => typeof v === 'boolean')) return { ...col, dtype: 'boolean', values: vals };
  if (present.every((v) => typeof v === 'number' || typeof v === 'bigint')) {
    const allInt = present.every((v) => typeof v === 'bigint' || Number.isInteger(v));
    return { ...col, dtype: allInt ? 'Int64' : 'Float64', values: vals };
  }
  if (present.every((v) => typeof v === 'string')) return { ...col, dtype: 'string', values: vals };
  if (present.every((v) => v instanceof PyDateTime && !v.tzinfo)) return { ...col, dtype: 'datetime64[ns]', values: vals };
  return { ...col, dtype: 'object', values: vals };
}

// ---------------------------------------------------------------------------
// astype
// ---------------------------------------------------------------------------

function toNumber(v: unknown, target: string): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t) || /^[+-]?(inf|infinity|nan)$/i.test(t)) {
      if (/^[+-]?inf/i.test(t)) return t.startsWith('-') ? -Infinity : Infinity;
      if (/nan/i.test(t)) return NaN;
      const n = Number(t);
      if (isIntDtype(target) && !/^[+-]?\d+$/.test(t)) throw valueError(`invalid literal for int() with base 10: '${v}'`);
      return n;
    }
    if (isIntDtype(target)) throw valueError(`invalid literal for int() with base 10: '${v}'`);
    throw valueError(`could not convert string to float: '${v}'`);
  }
  if (v instanceof PyDateTime) return v.epochMicros() * 1000;
  throw typeError(`int() argument must be a string, a bytes-like object or a real number, not '${v === null ? 'NoneType' : typeof v}'`);
}

function intBounds(dtype: string): [number, number] | null {
  const m = /^(u?)int(8|16|32|64)?$/i.exec(dtype);
  if (!m) return null;
  const bits = Number(m[2] ?? 64);
  if (bits === 64) return null;
  return m[1] ? [0, 2 ** bits - 1] : [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1];
}

function wrapInt(n: number, dtype: string): number {
  const b = intBounds(dtype);
  if (!b) return n;
  const span = b[1] - b[0] + 1;
  let r = (n - b[0]) % span;
  if (r < 0) r += span;
  return r + b[0];
}

function toDatetime(v: unknown): PyDateTime {
  if (v instanceof PyDateTime) return v;
  if (v instanceof PyDate) return new PyDateTime(v.year, v.month, v.day);
  if (typeof v === 'string') {
    const s = v.trim();
    const iso = s.replace(' ', 'T');
    try {
      const d = fromIsoFormat(iso, 'datetime');
      if (d instanceof PyDateTime) return d;
    } catch {
      /* fall through */
    }
    const ms = Date.parse(s);
    if (!Number.isNaN(ms)) return PyDateTime.fromTimestamp(ms / 1000);
    throw new PyException('DateParseError', `Unknown datetime string format, unable to parse: ${v}`);
  }
  if (typeof v === 'number') return PyDateTime.fromEpochMicros(Math.trunc(v / 1000));
  if (v instanceof Date) return PyDateTime.fromTimestamp(v.getTime() / 1000);
  throw typeError(`<class '${typeof v}'> is not convertible to datetime`);
}

/** str() of a value as stored in a column of the given dtype. */
export function cellStr(v: unknown, dtype: string): string {
  if (typeof v === 'number' && isFloatDtype(dtype)) return dtype === 'float32' || dtype === 'Float32' ? float32Repr(v) : floatRepr(v);
  if (v instanceof PyDateTime && isDatetimeDtype(dtype)) return v.__str__();
  return pyStr(v);
}

export function astype(col: Column, typeName: string): Column {
  const t = String(typeName).trim();
  const src = col.dtype;
  const vals = col.values;
  const map = (fn: (v: unknown) => unknown, dtype: string, keepNA = true): Column => ({
    ...col,
    dtype,
    values: vals.map((v) => (keepNA && isNA(v) ? null : fn(v))),
  });

  if (NUMPY_INT.test(t) || t === 'int') {
    const dtype = t === 'int' ? 'int64' : t;
    if (vals.some(isNA)) {
      throw valueError(src === 'Int64' || NULLABLE_INT.test(src) ? 'cannot convert NA to integer' : 'Cannot convert non-finite values (NA or inf) to integer');
    }
    return map((v) => wrapInt(Math.trunc(toNumber(v, dtype)), dtype), dtype);
  }
  if (NULLABLE_INT.test(t)) {
    return map((v) => {
      const n = toNumber(v, t);
      if (!Number.isInteger(n)) throw new PyException('TypeError', `cannot safely cast non-equivalent float64 to ${t.toLowerCase()}`);
      return n;
    }, t);
  }
  if (t === 'float' || t === 'float64' || t === 'double' || t === 'f8') return map((v) => toNumber(v, 'float64'), 'float64');
  if (t === 'float32' || t === 'f4') return map((v) => Math.fround(toNumber(v, 'float32')), 'float32');
  if (t === 'float16') return map((v) => toNumber(v, 'float16'), 'float32');
  if (t === 'Float64' || t === 'Float32') return map((v) => (t === 'Float32' ? Math.fround(toNumber(v, t)) : toNumber(v, t)), t);
  if (t === 'string' || t === 'str' || t === 'U') {
    if (t === 'string') return map((v) => cellStr(v, src), 'string');
    return { ...col, dtype: 'object', values: vals.map((v) => (v === null || v === undefined ? (isDatetimeDtype(src) ? 'NaT' : 'None') : typeof v === 'number' && Number.isNaN(v) ? 'nan' : cellStr(v, src))) };
  }
  if (t === 'bool') {
    return { ...col, dtype: 'bool', values: vals.map((v) => (isNA(v) ? true : toPyBool(v))) };
  }
  if (t === 'boolean') {
    return map((v) => {
      if (typeof v === 'boolean') return v;
      if (typeof v === 'number') {
        if (v === 0 || v === 1) return v === 1;
        throw new PyException('TypeError', 'Need to pass bool-like values');
      }
      if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (['true', '1', '1.0'].includes(s)) return true;
        if (['false', '0', '0.0'].includes(s)) return false;
      }
      throw new PyException('TypeError', 'Need to pass bool-like values');
    }, 'boolean');
  }
  if (t === 'object' || t === 'O') return { ...col, dtype: 'object' };
  if (t === 'category') return { ...col, dtype: 'category' };
  if (t.startsWith('datetime64') || t === 'datetime' || t === 'M8[ns]') return map(toDatetime, 'datetime64[ns]');
  throw typeError(`data type '${t}' not understood`);
}

function toPyBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/** df.loc[indices, column] = None */
export function setNulls(col: Column, indices: number[]): Column {
  if (!indices.length) return col;
  const values = [...col.values];
  for (const i of indices) values[i] = null;
  let dtype = col.dtype;
  if (NUMPY_INT.test(dtype)) dtype = 'float64';
  else if (dtype === 'bool') dtype = 'object';
  return { ...col, dtype, values };
}

// ---------------------------------------------------------------------------
// number formatting helpers
// ---------------------------------------------------------------------------

/** Shortest repr of a float32 value (numpy style), e.g. 1.1 instead of 1.100000023841858. */
export function float32Repr(x: number): string {
  if (!Number.isFinite(x)) return floatRepr(x);
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  for (let p = 1; p <= 9; p++) {
    const s = x.toPrecision(p);
    if (Math.fround(Number(s)) === x) return floatRepr(Number(s));
  }
  return floatRepr(x);
}

/** pandas/ujson double formatting with double_precision=10. */
export function jsonDouble(x: number): string {
  if (Number.isNaN(x) || !Number.isFinite(x)) return 'null';
  if (x === 0) return '0.0';
  const ax = Math.abs(x);
  if (ax >= 1e16 || ax < 1e-10) {
    // %.10g-like exponent form: 1e+20, 1.5e-11
    let [m, e] = x.toExponential(9).split('e');
    m = m.replace(/\.?0+$/, '');
    const ev = Number(e);
    return `${m}e${ev < 0 ? '-' : '+'}${String(Math.abs(ev)).padStart(2, '0')}`;
  }
  let s = x.toFixed(10);
  s = s.replace(/0+$/, '');
  if (s.endsWith('.')) s += '0';
  return s;
}

export function cloneFrame(f: Frame): Frame {
  return { ...f, columns: f.columns.map((c) => ({ ...c, values: [...c.values] })) };
}

/** Convert a frame to JS records with native values (Date objects for dates). */
export function frameToRecords(f: Frame): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < f.rowCount; i++) {
    const r: Row = {};
    for (const c of f.columns) r[c.name] = toJsValue(c.values[i]);
    out.push(r);
  }
  return out;
}

export function toJsValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'number' && Number.isNaN(v)) return null;
  if (v instanceof PyDate) return v.toJsDate();
  if (v instanceof PyTime) return v.__str__();
  if (v instanceof PyDict || v instanceof PySet || Array.isArray(v)) return toJs(v);
  return v;
}
