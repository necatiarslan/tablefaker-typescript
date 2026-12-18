/** CSV, JSON and SQL writers reproducing pandas' to_csv / to_json and tablefaker's SQL output. */
import { PyDate, PyDateTime, PyTime } from '../python/modules/datetime.js';
import { PyDict, PySet, floatRepr, isTuple, pyStr } from '../python/values.js';
import { type Column, type Frame, cellStr, float32Repr, isDatetimeDtype, isFloatDtype, isNA, jsonDouble } from '../frame.js';

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');

function dateStr(d: PyDate): string {
  return `${pad4(d.year)}-${pad2(d.month)}-${pad2(d.day)}`;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

function csvQuote(s: string): string {
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Formatter for a datetime64 column (pandas picks one format for the whole column). */
function datetimeColumnFormatter(col: Column): (v: PyDateTime) => string {
  const present = col.values.filter((v) => v instanceof PyDateTime) as PyDateTime[];
  const allMidnight = present.every((d) => d.hour === 0 && d.minute === 0 && d.second === 0 && d.microsecond === 0);
  const anyMicro = present.some((d) => d.microsecond !== 0);
  return (d) => {
    const date = dateStr(d);
    if (allMidnight) return date;
    const time = `${pad2(d.hour)}:${pad2(d.minute)}:${pad2(d.second)}`;
    return anyMicro ? `${date} ${time}.${String(d.microsecond).padStart(6, '0')}` : `${date} ${time}`;
  };
}

function csvCellFormatter(col: Column): (v: unknown) => string {
  const dtype = col.dtype;
  if (isDatetimeDtype(dtype)) {
    const f = datetimeColumnFormatter(col);
    return (v) => (isNA(v) ? '' : v instanceof PyDateTime ? f(v) : pyStr(v));
  }
  return (v) => {
    if (isNA(v)) return '';
    if (typeof v === 'number') {
      if (isFloatDtype(dtype)) return dtype.toLowerCase() === 'float32' ? float32Repr(v) : floatRepr(v);
      return pyStr(v);
    }
    if (v instanceof PyDateTime) return v.__str__();
    if (v instanceof PyDate) return dateStr(v);
    return cellStr(v, dtype);
  };
}

export function frameToCsv(frame: Frame): string {
  const lines: string[] = [];
  const single = frame.columns.length === 1;
  const fmt = (cells: string[]) => (single && cells[0] === '' ? '""' : cells.map(csvQuote).join(','));
  lines.push(fmt(frame.columns.map((c) => c.name)));
  const formatters = frame.columns.map(csvCellFormatter);
  for (let i = 0; i < frame.rowCount; i++) {
    lines.push(fmt(frame.columns.map((c, j) => formatters[j](c.values[i]))));
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// JSON (pandas to_json orient=records, indent=4, date_format=iso)
// ---------------------------------------------------------------------------

/** ujson string escaping (ensure_ascii, escaped forward slashes). */
export function ujsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i];
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '/') out += '\\/';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (c < 0x20 || c > 0x7e) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out + '"';
}

function isoMillis(d: PyDate): string {
  if (d instanceof PyDateTime) {
    let s = `${dateStr(d)}T${pad2(d.hour)}:${pad2(d.minute)}:${pad2(d.second)}.${String(Math.floor(d.microsecond / 1000)).padStart(3, '0')}`;
    if (d.tzinfo) s += 'Z';
    return s;
  }
  return `${dateStr(d)}T00:00:00.000`;
}

function jsonValue(v: unknown, dtype: string, level: number, indent: number): string {
  if (isNA(v)) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'null';
    if (isFloatDtype(dtype)) return jsonDouble(v);
    return Number.isInteger(v) ? String(v) : jsonDouble(v);
  }
  if (typeof v === 'string') return ujsonString(v);
  if (v instanceof PyDate) return ujsonString(isoMillis(v));
  if (v instanceof PyTime) return ujsonString(v.__str__());
  const inner = ' '.repeat(indent * (level + 1));
  const outer = ' '.repeat(indent * level);
  if (Array.isArray(v) || v instanceof PySet) {
    const items = [...(v as Iterable<unknown>)];
    if (!items.length) return '[]';
    return '[\n' + items.map((x) => inner + jsonValue(x, 'object', level + 1, indent)).join(',\n') + '\n' + outer + ']';
  }
  if (v instanceof PyDict || (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype)) {
    const entries = v instanceof PyDict ? v.entries() : Object.entries(v as object);
    if (!entries.length) return '{}';
    return '{\n' + entries.map(([k, x]) => inner + ujsonString(pyStr(k)) + ':' + jsonValue(x, 'object', level + 1, indent)).join(',\n') + '\n' + outer + '}';
  }
  if (v instanceof Uint8Array) return ujsonString(Buffer.from(v).toString('latin1'));
  return ujsonString(pyStr(v));
}

export function frameToJson(frame: Frame, indent = 4): string {
  if (frame.rowCount === 0) return '[]';
  const rowIndent = ' '.repeat(indent);
  const cellIndent = ' '.repeat(indent * 2);
  const rows: string[] = [];
  for (let i = 0; i < frame.rowCount; i++) {
    const cells = frame.columns.map((c) => `${cellIndent}${ujsonString(c.name)}:${jsonValue(c.values[i], c.dtype, 2, indent)}`);
    rows.push(`${rowIndent}{\n${cells.join(',\n')}\n${rowIndent}}`);
  }
  return `[\n${rows.join(',\n')}\n]`;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

function sqlValue(v: unknown, dtype: string): string {
  if (v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))) {
    // numpy NaN / NaT are not None/pd.NA in Python, so str() of them is written
    if (dtype === 'float64' || dtype === 'float32' || dtype === 'float16') return 'nan';
    if (isDatetimeDtype(dtype)) return "'NaT'";
    return 'NULL';
  }
  if (typeof v === 'string' || v instanceof PyDate) {
    const s = v instanceof PyDateTime ? v.__str__() : v instanceof PyDate ? dateStr(v) : v;
    return `'${s.replace(/'/g, "''")}'`;
  }
  if (typeof v === 'number') {
    if (isFloatDtype(dtype)) return dtype.toLowerCase() === 'float32' ? float32Repr(v) : floatRepr(v);
    return pyStr(v);
  }
  if (isTuple(v) || Array.isArray(v)) return pyStr(v);
  return pyStr(v);
}

export function frameToSql(frame: Frame): string {
  let script = `INSERT INTO ${frame.name}\n(${frame.columns.map((c) => c.name).join(', ')})\nVALUES\n`;
  for (let i = 0; i < frame.rowCount; i++) {
    script += `(${frame.columns.map((c) => sqlValue(c.values[i], c.dtype)).join(', ')}),\n`;
  }
  script = script.replace(/[,\n]+$/, '');
  return script + ';';
}
