/**
 * Python value model used by the embedded interpreter.
 *
 * Mapping between Python and JavaScript values:
 *   None        -> null (undefined is treated as None too)
 *   bool        -> boolean
 *   int, float  -> number (bigint is accepted and converted where needed)
 *   str         -> string
 *   list        -> Array
 *   tuple       -> frozen Array marked with TUPLE (see makeTuple)
 *   dict        -> PyDict
 *   set         -> PySet
 *   bytes       -> Uint8Array
 *   callables   -> JS functions. Keyword arguments are passed as a trailing
 *                  object marked with KWARGS (see makeKwargs / splitKwargs).
 */

export const TUPLE = Symbol.for('tablefaker.tuple');
export const KWARGS = Symbol.for('tablefaker.kwargs');
export const PY_NAME = Symbol.for('tablefaker.pyname');

export type Kwargs = Record<string, unknown> & { [KWARGS]: true };

// ---------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------

/** Exception hierarchy (child -> parent), used for `except` matching. */
const EXC_PARENTS: Record<string, string> = {
  BaseException: '',
  Exception: 'BaseException',
  ArithmeticError: 'Exception',
  ZeroDivisionError: 'ArithmeticError',
  OverflowError: 'ArithmeticError',
  LookupError: 'Exception',
  KeyError: 'LookupError',
  IndexError: 'LookupError',
  TypeError: 'Exception',
  ValueError: 'Exception',
  NameError: 'Exception',
  AttributeError: 'Exception',
  RuntimeError: 'Exception',
  NotImplementedError: 'RuntimeError',
  StopIteration: 'Exception',
  AssertionError: 'Exception',
  ImportError: 'Exception',
  ModuleNotFoundError: 'ImportError',
  SyntaxError: 'Exception',
  UnboundLocalError: 'NameError',
};

export class PyException extends Error {
  readonly pyType: string;
  readonly args: unknown[];
  constructor(pyType: string, message = '', args?: unknown[]) {
    super(message);
    this.pyType = pyType;
    this.name = pyType;
    this.args = args ?? (message ? [message] : []);
  }
  isInstance(typeName: string): boolean {
    let t: string | undefined = this.pyType;
    while (t) {
      if (t === typeName) return true;
      t = EXC_PARENTS[t];
    }
    return typeName === 'BaseException' || (typeName === 'Exception' && this.pyType in EXC_PARENTS === false);
  }
  override toString(): string {
    return this.message;
  }
}

export const EXCEPTION_NAMES = Object.keys(EXC_PARENTS);

export function typeError(msg: string): PyException {
  return new PyException('TypeError', msg);
}
export function valueError(msg: string): PyException {
  return new PyException('ValueError', msg);
}

// ---------------------------------------------------------------------------
// Tuples, kwargs
// ---------------------------------------------------------------------------

export function makeTuple<T>(items: T[]): T[] {
  Object.defineProperty(items, TUPLE, { value: true, enumerable: false });
  return Object.freeze(items) as T[];
}

export function isTuple(v: unknown): v is unknown[] {
  return Array.isArray(v) && (v as any)[TUPLE] === true;
}

export function makeKwargs(obj: Record<string, unknown>): Kwargs {
  Object.defineProperty(obj, KWARGS, { value: true, enumerable: false });
  return obj as Kwargs;
}

export function isKwargs(v: unknown): v is Kwargs {
  return v !== null && typeof v === 'object' && (v as any)[KWARGS] === true;
}

/** Split a JS argument list into positional arguments and keyword arguments. */
export function splitKwargs(args: unknown[]): [unknown[], Record<string, unknown>] {
  if (args.length > 0 && isKwargs(args[args.length - 1])) {
    return [args.slice(0, -1), { ...(args[args.length - 1] as Record<string, unknown>) }];
  }
  return [args, {}];
}

/**
 * Wrap an implementation that takes named parameters into a JS function that
 * accepts Python-style positional and keyword arguments.
 *
 *   const f = pyfn('round', ['number', ['ndigits', null]], (a) => ...)
 */
export type ParamSpec = Array<string | [string, unknown]>;

export function bindParams(
  name: string,
  params: ParamSpec,
  args: unknown[],
  kwargs: Record<string, unknown>,
  opts: { varargs?: boolean; varkw?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const names = params.map((p) => (Array.isArray(p) ? p[0] : p));
  if (args.length > names.length && !opts.varargs) {
    throw typeError(`${name}() takes ${names.length} positional arguments but ${args.length} were given`);
  }
  names.forEach((n, i) => {
    if (i < args.length) out[n] = args[i];
  });
  if (opts.varargs) out['*args'] = args.slice(names.length);
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(kwargs)) {
    if (names.includes(k)) {
      if (k in out) throw typeError(`${name}() got multiple values for argument '${k}'`);
      out[k] = v;
    } else if (opts.varkw) {
      extra[k] = v;
    } else {
      throw typeError(`${name}() got an unexpected keyword argument '${k}'`);
    }
  }
  if (opts.varkw) out['**kwargs'] = extra;
  params.forEach((p) => {
    const n = Array.isArray(p) ? p[0] : p;
    if (!(n in out)) {
      if (Array.isArray(p)) out[n] = p[1];
      else throw typeError(`${name}() missing required argument: '${n}'`);
    }
  });
  return out;
}

export function pyfn<R>(
  name: string,
  params: ParamSpec,
  impl: (a: Record<string, any>) => R,
  opts: { varargs?: boolean; varkw?: boolean } = {},
): (...args: unknown[]) => R {
  const f = (...raw: unknown[]) => {
    const [args, kwargs] = splitKwargs(raw);
    return impl(bindParams(name, params, args, kwargs, opts));
  };
  Object.defineProperty(f, 'name', { value: name });
  (f as any)[PY_NAME] = name;
  return f;
}

// ---------------------------------------------------------------------------
// dict / set with Python key semantics
// ---------------------------------------------------------------------------

export function hashKey(v: unknown): unknown {
  if (v === undefined) return null;
  if (v === true) return 1;
  if (v === false) return 0;
  if (typeof v === 'bigint') return Number(v);
  if (v === null || typeof v === 'number' || typeof v === 'string') return v;
  if (Array.isArray(v)) {
    if (!isTuple(v)) throw typeError("unhashable type: 'list'");
    return '\u0000t(' + v.map((x) => String(typeof x) + ':' + String(hashKey(x))).join(',') + ')';
  }
  if (v instanceof PyDict) throw typeError("unhashable type: 'dict'");
  if (v instanceof PySet) throw typeError("unhashable type: 'set'");
  if (typeof v === 'object' && typeof (v as any).__hash__ === 'function') return '\u0000h' + (v as any).__hash__();
  return v;
}

export class PyDict implements Iterable<unknown> {
  private readonly map = new Map<unknown, [unknown, unknown]>();

  static fromEntries(entries: Iterable<[unknown, unknown]>): PyDict {
    const d = new PyDict();
    for (const [k, v] of entries) d.set(k, v);
    return d;
  }

  static fromObject(obj: Record<string, unknown>): PyDict {
    return PyDict.fromEntries(Object.entries(obj));
  }

  get size(): number {
    return this.map.size;
  }
  has(k: unknown): boolean {
    return this.map.has(hashKey(k));
  }
  get(k: unknown): unknown {
    const e = this.map.get(hashKey(k));
    if (!e) throw new PyException('KeyError', pyRepr(k), [k]);
    return e[1];
  }
  getOr(k: unknown, def: unknown): unknown {
    const e = this.map.get(hashKey(k));
    return e ? e[1] : def;
  }
  set(k: unknown, v: unknown): void {
    const h = hashKey(k);
    const e = this.map.get(h);
    if (e) e[1] = v;
    else this.map.set(h, [k, v]);
  }
  delete(k: unknown): unknown {
    const h = hashKey(k);
    const e = this.map.get(h);
    if (!e) throw new PyException('KeyError', pyRepr(k), [k]);
    this.map.delete(h);
    return e[1];
  }
  clear(): void {
    this.map.clear();
  }
  keys(): unknown[] {
    return [...this.map.values()].map((e) => e[0]);
  }
  values(): unknown[] {
    return [...this.map.values()].map((e) => e[1]);
  }
  entries(): [unknown, unknown][] {
    return [...this.map.values()].map((e) => [e[0], e[1]]);
  }
  [Symbol.iterator](): Iterator<unknown> {
    return this.keys()[Symbol.iterator]();
  }
  copy(): PyDict {
    return PyDict.fromEntries(this.entries());
  }
  /** Convert to a plain object (keys stringified). */
  toObject(): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    for (const [k, v] of this.entries()) o[typeof k === 'string' ? k : pyStr(k)] = toJs(v);
    return o;
  }
  toJSON(): Record<string, unknown> {
    return this.toObject();
  }
}

export class PySet implements Iterable<unknown> {
  private readonly map = new Map<unknown, unknown>();
  frozen = false;
  constructor(items?: Iterable<unknown>) {
    if (items) for (const i of items) this.add(i);
  }
  get size(): number {
    return this.map.size;
  }
  has(v: unknown): boolean {
    return this.map.has(hashKey(v));
  }
  add(v: unknown): void {
    const h = hashKey(v);
    if (!this.map.has(h)) this.map.set(h, v);
  }
  delete(v: unknown): boolean {
    return this.map.delete(hashKey(v));
  }
  clear(): void {
    this.map.clear();
  }
  values(): unknown[] {
    return [...this.map.values()];
  }
  [Symbol.iterator](): Iterator<unknown> {
    return this.values()[Symbol.iterator]();
  }
  toJSON(): unknown[] {
    return this.values().map(toJs);
  }
}

/** Lazy range object. */
export class PyRange implements Iterable<number> {
  constructor(
    readonly start: number,
    readonly stop: number,
    readonly step: number,
  ) {
    if (step === 0) throw valueError('range() arg 3 must not be zero');
  }
  get length(): number {
    const n = Math.ceil((this.stop - this.start) / this.step);
    return n > 0 ? n : 0;
  }
  at(i: number): number {
    const n = this.length;
    if (i < 0) i += n;
    if (i < 0 || i >= n) throw new PyException('IndexError', 'range object index out of range');
    return this.start + i * this.step;
  }
  *[Symbol.iterator](): Iterator<number> {
    if (this.step > 0) for (let i = this.start; i < this.stop; i += this.step) yield i;
    else for (let i = this.start; i > this.stop; i += this.step) yield i;
  }
  toArray(): number[] {
    return [...this];
  }
}

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

/** Convert interpreter values to plain JS values (for plugins / output). */
export function toJs(v: unknown): unknown {
  if (v instanceof PyDict) return v.toObject();
  if (v instanceof PySet) return v.values().map(toJs);
  if (v instanceof PyRange) return v.toArray();
  if (Array.isArray(v)) return v.map(toJs);
  return v;
}

export function typeName(v: unknown): string {
  if (v === null || v === undefined) return 'NoneType';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (typeof v === 'bigint') return 'int';
  if (typeof v === 'string') return 'str';
  if (isTuple(v)) return 'tuple';
  if (Array.isArray(v)) return 'list';
  if (v instanceof PyDict) return 'dict';
  if (v instanceof PySet) return v.frozen ? 'frozenset' : 'set';
  if (v instanceof PyRange) return 'range';
  if (v instanceof Uint8Array) return 'bytes';
  if (typeof v === 'function') return 'function';
  if (typeof v === 'object' && typeof (v as any).__class_name__ === 'string') return (v as any).__class_name__;
  if (typeof v === 'object' && v.constructor && v.constructor.name) return v.constructor.name;
  return 'object';
}

export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (v === true) return true;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'bigint') return v !== 0n;
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof PyDict || v instanceof PySet) return v.size > 0;
  if (v instanceof PyRange) return v.length > 0;
  if (v instanceof Uint8Array) return v.length > 0;
  if (typeof v === 'object') {
    const o = v as any;
    if (typeof o.__bool__ === 'function') return !!o.__bool__();
    if (typeof o.__len__ === 'function') return o.__len__() > 0;
  }
  return true;
}

// ---------------------------------------------------------------------------
// repr / str
// ---------------------------------------------------------------------------

/** Python's repr() for floats. */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return 'nan';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (Object.is(x, -0)) return '-0.0';
  // shortest round-trip digits
  const exp = x.toExponential(); // e.g. "1.2345e+3"
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(exp)!;
  const sign = m[1];
  const digits = m[2] + (m[3] ?? '');
  const e = parseInt(m[4], 10);
  if (e >= -5 && e < 16) {
    // fixed notation
    let s: string;
    if (e >= 0) {
      if (digits.length <= e + 1) s = digits + '0'.repeat(e + 1 - digits.length) + '.0';
      else s = digits.slice(0, e + 1) + '.' + digits.slice(e + 1);
    } else {
      s = '0.' + '0'.repeat(-e - 1) + digits;
    }
    return sign + s;
  }
  const mant = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits;
  const es = (e < 0 ? '-' : '+') + String(Math.abs(e)).padStart(2, '0');
  return sign + mant + 'e' + es;
}

/** str() of a number: integers print without a fractional part. */
export function numberStr(x: number): string {
  if (Number.isInteger(x) && Math.abs(x) < 1e16) return String(x);
  if (Number.isInteger(x) && Number.isSafeInteger(x)) return String(x);
  return floatRepr(x);
}

export function strRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === quote) out += '\\' + quote;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += '\\x' + c.toString(16).padStart(2, '0');
    else out += ch;
  }
  return out + quote;
}

export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return numberStr(v);
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'string') return strRepr(v);
  if (isTuple(v)) return v.length === 1 ? `(${pyRepr(v[0])},)` : `(${v.map(pyRepr).join(', ')})`;
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (v instanceof PyDict) return `{${v.entries().map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ')}}`;
  if (v instanceof PySet) return v.size === 0 ? 'set()' : `{${v.values().map(pyRepr).join(', ')}}`;
  if (v instanceof PyRange) return v.step === 1 ? `range(${v.start}, ${v.stop})` : `range(${v.start}, ${v.stop}, ${v.step})`;
  if (v instanceof Uint8Array) {
    let s = "b'";
    for (const b of v) s += b >= 0x20 && b < 0x7f && b !== 0x27 && b !== 0x5c ? String.fromCharCode(b) : '\\x' + b.toString(16).padStart(2, '0');
    return s + "'";
  }
  if (typeof v === 'object' && typeof (v as any).__repr__ === 'function') return (v as any).__repr__();
  if (typeof v === 'function') return `<function ${(v as any)[PY_NAME] ?? v.name ?? 'anonymous'}>`;
  if (v instanceof PyException) return `${v.pyType}(${v.args.map(pyRepr).join(', ')})`;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

export function pyStr(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return 'None';
  if (typeof v === 'number') return numberStr(v);
  if (v instanceof PyException) return v.message;
  if (typeof v === 'object' && typeof (v as any).__str__ === 'function') return (v as any).__str__();
  return pyRepr(v);
}

// ---------------------------------------------------------------------------
// Iteration
// ---------------------------------------------------------------------------

export function iterate(v: unknown): Iterable<unknown> {
  if (v === null || v === undefined) throw typeError(`'NoneType' object is not iterable`);
  if (typeof v === 'string' || Array.isArray(v)) return v;
  if (v instanceof PyDict || v instanceof PySet || v instanceof PyRange || v instanceof Uint8Array) return v as Iterable<unknown>;
  if (v instanceof Map) return v.keys();
  if (v instanceof Set) return v;
  if (typeof v === 'object' && typeof (v as any)[Symbol.iterator] === 'function') return v as Iterable<unknown>;
  if (typeof v === 'object' && typeof (v as any).__iter__ === 'function') return (v as any).__iter__();
  if (typeof v === 'object') return Object.keys(v as object);
  throw typeError(`'${typeName(v)}' object is not iterable`);
}

export function toList(v: unknown): unknown[] {
  if (Array.isArray(v)) return [...v];
  return [...iterate(v)];
}

export function pyLen(v: unknown): number {
  if (typeof v === 'string') return [...v].length;
  if (Array.isArray(v)) return v.length;
  if (v instanceof PyDict || v instanceof PySet) return v.size;
  if (v instanceof PyRange) return v.length;
  if (v instanceof Uint8Array) return v.length;
  if (v instanceof Map || v instanceof Set) return v.size;
  if (v !== null && typeof v === 'object') {
    if (typeof (v as any).__len__ === 'function') return (v as any).__len__();
    return Object.keys(v).length;
  }
  throw typeError(`object of type '${typeName(v)}' has no len()`);
}

// ---------------------------------------------------------------------------
// Equality / ordering
// ---------------------------------------------------------------------------

function num(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  return null;
}

export function pyEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a === null || b === null) return a === b;
  const na = num(a);
  const nb = num(b);
  if (na !== null && nb !== null) return na === nb;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (isTuple(a) !== isTuple(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!pyEquals(a[i], b[i])) return false;
    return true;
  }
  if (a instanceof PyDict && b instanceof PyDict) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a.entries()) if (!b.has(k) || !pyEquals(v, b.get(k))) return false;
    return true;
  }
  if (a instanceof PySet && b instanceof PySet) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  if (typeof a === 'object' && typeof (a as any).__eq__ === 'function') {
    const r = (a as any).__eq__(b);
    if (r !== NOT_IMPLEMENTED) return !!r;
  }
  if (typeof b === 'object' && typeof (b as any).__eq__ === 'function') {
    const r = (b as any).__eq__(a);
    if (r !== NOT_IMPLEMENTED) return !!r;
  }
  return false;
}

export const NOT_IMPLEMENTED = Symbol.for('tablefaker.NotImplemented');

/** Returns negative, 0 or positive. Throws TypeError for unorderable types. */
export function pyCompare(a: unknown, b: unknown): number {
  const na = num(a);
  const nb = num(b);
  if (na !== null && nb !== null) return na < nb ? -1 : na > nb ? 1 : na === nb ? 0 : NaN;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      if (!pyEquals(a[i], b[i])) return pyCompare(a[i], b[i]);
    }
    return a.length - b.length;
  }
  if (a instanceof PySet && b instanceof PySet) {
    // subset ordering
    const sub = (x: PySet, y: PySet) => x.values().every((v) => y.has(v));
    if (sub(a, b) && sub(b, a)) return 0;
    if (sub(a, b)) return -1;
    if (sub(b, a)) return 1;
    return NaN;
  }
  if (a !== null && typeof a === 'object' && typeof (a as any).__cmp__ === 'function') {
    const r = (a as any).__cmp__(b);
    if (r !== NOT_IMPLEMENTED) return r as number;
  }
  if (b !== null && typeof b === 'object' && typeof (b as any).__cmp__ === 'function') {
    const r = (b as any).__cmp__(a);
    if (r !== NOT_IMPLEMENTED) return -(r as number);
  }
  throw typeError(`'<' not supported between instances of '${typeName(a)}' and '${typeName(b)}'`);
}

export function pyContains(container: unknown, item: unknown): boolean {
  if (typeof container === 'string') {
    if (typeof item !== 'string') throw typeError(`'in <string>' requires string as left operand, not ${typeName(item)}`);
    return container.includes(item);
  }
  if (Array.isArray(container)) return container.some((x) => pyEquals(x, item));
  if (container instanceof PyDict || container instanceof PySet) return container.has(item);
  if (container instanceof PyRange) {
    if (typeof item !== 'number' || !Number.isInteger(item)) return false;
    const { start, stop, step } = container;
    if (step > 0 ? item < start || item >= stop : item > start || item <= stop) return false;
    return (item - start) % step === 0;
  }
  if (container instanceof Map || container instanceof Set) return container.has(item);
  if (container instanceof Uint8Array) return container.includes(item as number);
  if (container !== null && typeof container === 'object') {
    if (typeof (container as any).__contains__ === 'function') return !!(container as any).__contains__(item);
    if (typeof (container as any)[Symbol.iterator] === 'function') {
      for (const x of container as Iterable<unknown>) if (pyEquals(x, item)) return true;
      return false;
    }
    return Object.prototype.hasOwnProperty.call(container, item as PropertyKey);
  }
  throw typeError(`argument of type '${typeName(container)}' is not iterable`);
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** Python's floor-modulo. */
export function pyMod(a: number, b: number): number {
  if (b === 0) throw new PyException('ZeroDivisionError', 'integer modulo by zero');
  const r = a % b;
  return r !== 0 && r < 0 !== b < 0 ? r + b : r;
}

export function pyFloorDiv(a: number, b: number): number {
  if (b === 0) throw new PyException('ZeroDivisionError', 'integer division or modulo by zero');
  return Math.floor(a / b);
}

/** Exact rational value of a double: [numerator, denominator] as bigints. */
function exactRational(x: number): [bigint, bigint] {
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x);
  const hi = buf.getUint32(0);
  const lo = buf.getUint32(4);
  const sign = hi >>> 31 ? -1n : 1n;
  const expBits = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp: number;
  if (expBits === 0) exp = -1074;
  else {
    mant |= 1n << 52n;
    exp = expBits - 1075;
  }
  if (exp >= 0) return [sign * (mant << BigInt(exp)), 1n];
  return [sign * mant, 1n << BigInt(-exp)];
}

/** Python's round() with round-half-to-even on the exact binary value. */
export function pyRound(x: number, ndigits?: number | null): number {
  if (!Number.isFinite(x)) {
    if (ndigits === undefined || ndigits === null) throw new PyException('OverflowError', 'cannot convert float infinity to integer');
    return x;
  }
  if (ndigits === undefined || ndigits === null) {
    const f = Math.floor(x);
    const d = x - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }
  if (Number.isInteger(x) && ndigits >= 0) return x;
  if (ndigits > 22) return x;
  const [n, d] = exactRational(x);
  let num: bigint;
  let den: bigint;
  if (ndigits >= 0) {
    num = n * 10n ** BigInt(ndigits);
    den = d;
  } else {
    num = n;
    den = d * 10n ** BigInt(-ndigits);
  }
  const neg = num < 0n;
  if (neg) num = -num;
  let q = num / den;
  const r = num - q * den;
  const twice = r * 2n;
  if (twice > den || (twice === den && q % 2n === 1n)) q += 1n;
  if (neg) q = -q;
  const result = ndigits >= 0 ? Number(q) / 10 ** ndigits : Number(q) * 10 ** -ndigits;
  // Number(q)/10**n is correctly rounded for the digit counts used in practice
  return ndigits >= 0 ? parseFloat(result.toFixed(Math.min(ndigits, 100))) : result;
}

export function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}
