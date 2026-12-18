/**
 * Runtime operations for the interpreter: operators, attribute and item
 * access, calls, and the methods of built-in types (str, list, dict, set...).
 */
import { formatValue, percentFormat, strFormat } from './format.js';
import {
  KWARGS,
  NOT_IMPLEMENTED,
  PY_NAME,
  PyDict,
  PyException,
  PyRange,
  PySet,
  bindParams,
  hashKey,
  isTuple,
  iterate,
  makeKwargs,
  makeTuple,
  pyCompare,
  pyContains,
  pyEquals,
  pyFloorDiv,
  pyLen,
  pyMod,
  pyRepr,
  pyStr,
  splitKwargs,
  toList,
  truthy,
  typeError,
  typeName,
  valueError,
} from './values.js';

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

function isClass(fn: Function): boolean {
  return /^class[\s{]/.test(Function.prototype.toString.call(fn));
}

export function callValue(fn: unknown, args: unknown[], kwargs?: Record<string, unknown> | null): unknown {
  if (typeof fn !== 'function') {
    if (fn !== null && typeof fn === 'object' && typeof (fn as any).__call__ === 'function') {
      return callValue((fn as any).__call__.bind(fn), args, kwargs);
    }
    throw typeError(`'${typeName(fn)}' object is not callable`);
  }
  const hasKw = kwargs && Object.keys(kwargs).length > 0;
  const finalArgs = hasKw ? [...args, makeKwargs({ ...kwargs })] : args;
  if (isClass(fn) && !(fn as any)[PY_NAME]) return new (fn as any)(...finalArgs);
  return fn(...finalArgs);
}

// ---------------------------------------------------------------------------
// Binary operators
// ---------------------------------------------------------------------------

const DUNDER: Record<string, [string, string]> = {
  '+': ['__add__', '__radd__'],
  '-': ['__sub__', '__rsub__'],
  '*': ['__mul__', '__rmul__'],
  '/': ['__truediv__', '__rtruediv__'],
  '//': ['__floordiv__', '__rfloordiv__'],
  '%': ['__mod__', '__rmod__'],
  '**': ['__pow__', '__rpow__'],
  '&': ['__and__', '__rand__'],
  '|': ['__or__', '__ror__'],
  '^': ['__xor__', '__rxor__'],
  '<<': ['__lshift__', '__rlshift__'],
  '>>': ['__rshift__', '__rrshift__'],
  '@': ['__matmul__', '__rmatmul__'],
};

function asNum(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  return null;
}

function unsupported(op: string, a: unknown, b: unknown): PyException {
  return typeError(`unsupported operand type(s) for ${op}: '${typeName(a)}' and '${typeName(b)}'`);
}

export function binaryOp(op: string, a: unknown, b: unknown): unknown {
  const x = asNum(a);
  const y = asNum(b);
  if (x !== null && y !== null) {
    switch (op) {
      case '+':
        return x + y;
      case '-':
        return x - y;
      case '*':
        return x * y;
      case '/':
        if (y === 0) throw new PyException('ZeroDivisionError', 'division by zero');
        return x / y;
      case '//':
        return pyFloorDiv(x, y);
      case '%':
        return pyMod(x, y);
      case '**':
        if (x === 0 && y < 0) throw new PyException('ZeroDivisionError', '0.0 cannot be raised to a negative power');
        return x ** y;
      case '&':
        return Number(BigInt(Math.trunc(x)) & BigInt(Math.trunc(y)));
      case '|':
        return Number(BigInt(Math.trunc(x)) | BigInt(Math.trunc(y)));
      case '^':
        return Number(BigInt(Math.trunc(x)) ^ BigInt(Math.trunc(y)));
      case '<<':
        return Number(BigInt(Math.trunc(x)) << BigInt(Math.trunc(y)));
      case '>>':
        return Number(BigInt(Math.trunc(x)) >> BigInt(Math.trunc(y)));
    }
  }
  // dunder methods on rich objects (dates, timedeltas, plugins...)
  const d = DUNDER[op];
  if (d) {
    if (a !== null && typeof a === 'object' && typeof (a as any)[d[0]] === 'function') {
      const r = (a as any)[d[0]](b);
      if (r !== NOT_IMPLEMENTED) return r;
    }
    if (b !== null && typeof b === 'object' && typeof (b as any)[d[1]] === 'function') {
      const r = (b as any)[d[1]](a);
      if (r !== NOT_IMPLEMENTED) return r;
    }
  }
  switch (op) {
    case '+':
      if (typeof a === 'string' && typeof b === 'string') return a + b;
      if (typeof a === 'string') throw typeError(`can only concatenate str (not "${typeName(b)}") to str`);
      if (Array.isArray(a) && Array.isArray(b) && isTuple(a) === isTuple(b)) {
        const r = [...a, ...b];
        return isTuple(a) ? makeTuple(r) : r;
      }
      if (Array.isArray(a)) throw typeError(`can only concatenate ${typeName(a)} (not "${typeName(b)}") to ${typeName(a)}`);
      if (a instanceof Uint8Array && b instanceof Uint8Array) {
        const r = new Uint8Array(a.length + b.length);
        r.set(a);
        r.set(b, a.length);
        return r;
      }
      break;
    case '*': {
      const [seq, n] = y !== null ? [a, y] : x !== null ? [b, x] : [null, null];
      if (n !== null) {
        const count = Math.max(0, Math.trunc(n));
        if (typeof seq === 'string') return seq.repeat(count);
        if (Array.isArray(seq)) {
          const r: unknown[] = [];
          for (let i = 0; i < count; i++) r.push(...seq);
          return isTuple(seq) ? makeTuple(r) : r;
        }
      }
      break;
    }
    case '%':
      if (typeof a === 'string') return percentFormat(a, b);
      break;
    case '-':
      if (a instanceof PySet && b instanceof PySet) return new PySet(a.values().filter((v) => !b.has(v)));
      break;
    case '&':
      if (a instanceof PySet && b instanceof PySet) return new PySet(a.values().filter((v) => b.has(v)));
      break;
    case '|':
      if (a instanceof PySet && b instanceof PySet) return new PySet([...a, ...b]);
      if (a instanceof PyDict && b instanceof PyDict) {
        const r = a.copy();
        for (const [k, v] of b.entries()) r.set(k, v);
        return r;
      }
      break;
    case '^':
      if (a instanceof PySet && b instanceof PySet) return new PySet([...a.values().filter((v) => !b.has(v)), ...b.values().filter((v) => !a.has(v))]);
      break;
  }
  throw unsupported(op, a, b);
}

export function unaryOp(op: string, v: unknown): unknown {
  if (op === 'not') return !truthy(v);
  const n = asNum(v);
  if (n !== null) {
    if (op === '-') return -n;
    if (op === '+') return n;
    if (op === '~') return -Math.trunc(n) - 1;
  }
  const name = op === '-' ? '__neg__' : op === '+' ? '__pos__' : '__invert__';
  if (v !== null && typeof v === 'object' && typeof (v as any)[name] === 'function') return (v as any)[name]();
  throw typeError(`bad operand type for unary ${op}: '${typeName(v)}'`);
}

export function compareOp(op: string, a: unknown, b: unknown): boolean {
  switch (op) {
    case '==':
      return pyEquals(a, b);
    case '!=':
      return !pyEquals(a, b);
    case '<':
      return pyCompare(a, b) < 0;
    case '>':
      return pyCompare(a, b) > 0;
    case '<=':
      return pyEquals(a, b) || pyCompare(a, b) <= 0;
    case '>=':
      return pyEquals(a, b) || pyCompare(a, b) >= 0;
    case 'in':
      return pyContains(b, a);
    case 'not in':
      return !pyContains(b, a);
    case 'is':
      return a === b || ((a === null || a === undefined) && (b === null || b === undefined));
    case 'is not':
      return !(a === b || ((a === null || a === undefined) && (b === null || b === undefined)));
  }
  throw typeError(`unknown comparison ${op}`);
}

// ---------------------------------------------------------------------------
// Item access
// ---------------------------------------------------------------------------

export class SliceObj {
  constructor(
    readonly start: number | null,
    readonly stop: number | null,
    readonly step: number | null,
  ) {}
  indices(len: number): [number, number, number] {
    const step = this.step ?? 1;
    if (step === 0) throw valueError('slice step cannot be zero');
    const norm = (v: number | null, def: number, lo: number, hi: number) => {
      if (v === null) return def;
      if (v < 0) v += len;
      return Math.min(Math.max(v, lo), hi);
    };
    if (step > 0) return [norm(this.start, 0, 0, len), norm(this.stop, len, 0, len), step];
    return [norm(this.start, len - 1, -1, len - 1), norm(this.stop, -1, -1, len - 1), step];
  }
  __repr__(): string {
    return `slice(${pyRepr(this.start)}, ${pyRepr(this.stop)}, ${pyRepr(this.step)})`;
  }
}

function sliceSeq<T>(seq: T[], s: SliceObj): T[] {
  const [start, stop, step] = s.indices(seq.length);
  const out: T[] = [];
  if (step > 0) for (let i = start; i < stop; i += step) out.push(seq[i]);
  else for (let i = start; i > stop; i += step) out.push(seq[i]);
  return out;
}

function normIndex(i: unknown, len: number, what: string): number {
  let n = asNum(i);
  if (n === null || !Number.isInteger(n)) throw typeError(`${what} indices must be integers or slices, not ${typeName(i)}`);
  if (n < 0) n += len;
  if (n < 0 || n >= len) throw new PyException('IndexError', `${what} index out of range`);
  return n;
}

export function getItem(obj: unknown, key: unknown): unknown {
  if (Array.isArray(obj)) {
    if (key instanceof SliceObj) {
      const r = sliceSeq(obj, key);
      return isTuple(obj) ? makeTuple(r) : r;
    }
    return obj[normIndex(key, obj.length, isTuple(obj) ? 'tuple' : 'list')];
  }
  if (typeof obj === 'string') {
    const chars = [...obj];
    if (key instanceof SliceObj) return sliceSeq(chars, key).join('');
    return chars[normIndex(key, chars.length, 'string')];
  }
  if (obj instanceof PyDict) {
    return obj.get(key);
  }
  if (obj instanceof PyRange) {
    if (key instanceof SliceObj) return sliceSeq(obj.toArray(), key);
    return obj.at(normIndex(key, obj.length, 'range'));
  }
  if (obj instanceof Uint8Array) {
    if (key instanceof SliceObj) return Uint8Array.from(sliceSeq([...obj], key));
    return obj[normIndex(key, obj.length, 'index')];
  }
  if (obj instanceof Map) {
    if (!obj.has(key)) throw new PyException('KeyError', pyRepr(key), [key]);
    return obj.get(key);
  }
  if (obj !== null && typeof obj === 'object') {
    if (typeof (obj as any).__getitem__ === 'function') return (obj as any).__getitem__(key);
    const k = typeof key === 'number' || typeof key === 'string' ? key : pyStr(key);
    if (!Object.prototype.hasOwnProperty.call(obj, k)) throw new PyException('KeyError', pyRepr(key), [key]);
    return (obj as any)[k];
  }
  throw typeError(`'${typeName(obj)}' object is not subscriptable`);
}

export function setItem(obj: unknown, key: unknown, value: unknown): void {
  if (Array.isArray(obj)) {
    if (isTuple(obj)) throw typeError("'tuple' object does not support item assignment");
    if (key instanceof SliceObj) {
      const [start, stop, step] = key.indices(obj.length);
      if (step !== 1) throw valueError('extended slice assignment is not supported');
      obj.splice(start, Math.max(0, stop - start), ...toList(value));
      return;
    }
    obj[normIndex(key, obj.length, 'list assignment')] = value;
    return;
  }
  if (obj instanceof PyDict) return obj.set(key, value);
  if (obj instanceof Map) {
    obj.set(key, value);
    return;
  }
  if (obj !== null && typeof obj === 'object') {
    if (typeof (obj as any).__setitem__ === 'function') return (obj as any).__setitem__(key, value);
    (obj as any)[key as PropertyKey] = value;
    return;
  }
  throw typeError(`'${typeName(obj)}' object does not support item assignment`);
}

export function delItem(obj: unknown, key: unknown): void {
  if (Array.isArray(obj) && !isTuple(obj)) {
    if (key instanceof SliceObj) {
      const [start, stop] = key.indices(obj.length);
      obj.splice(start, Math.max(0, stop - start));
      return;
    }
    obj.splice(normIndex(key, obj.length, 'list assignment'), 1);
    return;
  }
  if (obj instanceof PyDict) {
    obj.delete(key);
    return;
  }
  if (obj !== null && typeof obj === 'object') {
    delete (obj as any)[key as PropertyKey];
    return;
  }
  throw typeError(`'${typeName(obj)}' object does not support item deletion`);
}

// ---------------------------------------------------------------------------
// Attribute access
// ---------------------------------------------------------------------------

type Methods = Record<string, (self: any, args: unknown[], kw: Record<string, unknown>) => unknown>;

function method(self: unknown, name: string, impl: (self: any, args: unknown[], kw: Record<string, unknown>) => unknown) {
  const f = (...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    return impl(self, args, kw);
  };
  (f as any)[PY_NAME] = name;
  return f;
}

function argsOf(name: string, args: unknown[], kw: Record<string, unknown>, params: Array<string | [string, unknown]>) {
  return bindParams(name, params, args, kw);
}

const WS = ' \t\n\r\x0b\x0c';
function stripChars(s: string, chars: unknown, left: boolean, right: boolean): string {
  const set = chars === null || chars === undefined ? WS : (chars as string);
  let a = 0;
  let b = s.length;
  if (left) while (a < b && set.includes(s[a])) a++;
  if (right) while (b > a && set.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

function pySplit(s: string, sep: unknown, maxsplit: number): string[] {
  if (sep === null || sep === undefined) {
    const out: string[] = [];
    let rest = s.replace(/^\s+/, '');
    while (rest.length) {
      if (maxsplit >= 0 && out.length >= maxsplit) {
        out.push(rest);
        return out;
      }
      const m = /\s+/.exec(rest);
      if (!m) {
        out.push(rest);
        break;
      }
      out.push(rest.slice(0, m.index));
      rest = rest.slice(m.index + m[0].length);
    }
    return out;
  }
  const sp = sep as string;
  if (sp === '') throw valueError('empty separator');
  const parts = s.split(sp);
  if (maxsplit >= 0 && parts.length > maxsplit + 1) return [...parts.slice(0, maxsplit), parts.slice(maxsplit).join(sp)];
  return parts;
}

function isUpperChar(c: string) {
  return c !== c.toLowerCase() && c === c.toUpperCase();
}
function isLowerChar(c: string) {
  return c !== c.toUpperCase() && c === c.toLowerCase();
}

function titleCase(s: string): string {
  let out = '';
  let prevCased = false;
  for (const c of s) {
    const cased = c.toLowerCase() !== c.toUpperCase();
    out += cased ? (prevCased ? c.toLowerCase() : c.toUpperCase()) : c;
    prevCased = cased;
  }
  return out;
}

const STR_METHODS: Methods = {
  upper: (s) => s.toUpperCase(),
  lower: (s) => s.toLowerCase(),
  casefold: (s) => s.toLowerCase(),
  title: (s) => titleCase(s),
  capitalize: (s) => (s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s),
  swapcase: (s) => [...(s as string)].map((c) => (isUpperChar(c) ? c.toLowerCase() : c.toUpperCase())).join(''),
  strip: (s, a) => stripChars(s, a[0], true, true),
  lstrip: (s, a) => stripChars(s, a[0], true, false),
  rstrip: (s, a) => stripChars(s, a[0], false, true),
  split: (s, a, k) => {
    const p = argsOf('split', a, k, [['sep', null], ['maxsplit', -1]]);
    return pySplit(s, p.sep, p.maxsplit as number);
  },
  rsplit: (s, a, k) => {
    const p = argsOf('rsplit', a, k, [['sep', null], ['maxsplit', -1]]);
    const max = p.maxsplit as number;
    if (max < 0) return pySplit(s, p.sep, -1);
    const rev = (x: string) => [...x].reverse().join('');
    const sep = p.sep === null ? null : rev(p.sep as string);
    return pySplit(rev(s), sep, max).map(rev).reverse();
  },
  splitlines: (s, a) => {
    const keep = truthy(a[0]);
    const parts = (s as string).split(/(\r\n|\n|\r)/);
    const out: string[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      if (i === parts.length - 1 && parts[i] === '') break;
      out.push(keep ? parts[i] + (parts[i + 1] ?? '') : parts[i]);
    }
    return out;
  },
  join: (s, a) => toList(a[0]).map((x) => {
    if (typeof x !== 'string') throw typeError(`sequence item: expected str instance, ${typeName(x)} found`);
    return x;
  }).join(s),
  replace: (s, a) => {
    const [old, nw, count] = a as [string, string, number?];
    if (count === undefined || count < 0) return (s as string).split(old).join(nw);
    let out = s as string;
    let res = '';
    let n = 0;
    while (n < count) {
      const i = out.indexOf(old);
      if (i < 0) break;
      res += out.slice(0, i) + nw;
      out = out.slice(i + old.length);
      n++;
      if (old === '') {
        res += out[0] ?? '';
        out = out.slice(1);
      }
    }
    return res + out;
  },
  startswith: (s, a) => {
    const pre = a[0];
    const str = (s as string).slice((a[1] as number) ?? 0, (a[2] as number) ?? undefined);
    return isTuple(pre) || Array.isArray(pre) ? pre.some((p) => str.startsWith(p as string)) : str.startsWith(pre as string);
  },
  endswith: (s, a) => {
    const suf = a[0];
    const str = (s as string).slice((a[1] as number) ?? 0, (a[2] as number) ?? undefined);
    return Array.isArray(suf) ? suf.some((p) => str.endsWith(p as string)) : str.endsWith(suf as string);
  },
  find: (s, a) => {
    const i = (s as string).slice(0, (a[2] as number) ?? undefined).indexOf(a[0] as string, (a[1] as number) ?? 0);
    return i;
  },
  rfind: (s, a) => (s as string).lastIndexOf(a[0] as string),
  index: (s, a) => {
    const i = (s as string).indexOf(a[0] as string, (a[1] as number) ?? 0);
    if (i < 0) throw valueError('substring not found');
    return i;
  },
  rindex: (s, a) => {
    const i = (s as string).lastIndexOf(a[0] as string);
    if (i < 0) throw valueError('substring not found');
    return i;
  },
  count: (s, a) => {
    const sub = a[0] as string;
    if (sub === '') return [...(s as string)].length + 1;
    return (s as string).split(sub).length - 1;
  },
  isdigit: (s) => s.length > 0 && /^\d+$/u.test(s),
  isnumeric: (s) => s.length > 0 && /^\p{N}+$/u.test(s),
  isdecimal: (s) => s.length > 0 && /^\d+$/u.test(s),
  isalpha: (s) => s.length > 0 && /^\p{L}+$/u.test(s),
  isalnum: (s) => s.length > 0 && /^[\p{L}\p{N}]+$/u.test(s),
  isspace: (s) => s.length > 0 && /^\s+$/.test(s),
  isupper: (s) => [...(s as string)].some(isUpperChar) && ![...(s as string)].some(isLowerChar),
  islower: (s) => [...(s as string)].some(isLowerChar) && ![...(s as string)].some(isUpperChar),
  istitle: (s) => s.length > 0 && titleCase(s) === s && /\p{L}/u.test(s),
  isidentifier: (s) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(s),
  isascii: (s) => /^[\x00-\x7f]*$/.test(s),
  zfill: (s, a) => {
    const w = a[0] as number;
    const str = s as string;
    if (str.length >= w) return str;
    const sign = str[0] === '-' || str[0] === '+' ? str[0] : '';
    return sign + '0'.repeat(w - str.length) + str.slice(sign.length);
  },
  ljust: (s, a) => (s as string).padEnd(a[0] as number, (a[1] as string) ?? ' '),
  rjust: (s, a) => (s as string).padStart(a[0] as number, (a[1] as string) ?? ' '),
  center: (s, a) => {
    const w = a[0] as number;
    const fill = (a[1] as string) ?? ' ';
    const str = s as string;
    if (w <= str.length) return str;
    const total = w - str.length;
    const left = Math.floor(total / 2) + (total & w & 1);
    return fill.repeat(left) + str + fill.repeat(total - left);
  },
  format: (s, a, k) => strFormat(s, a, k, getAttr, getItem),
  format_map: (s, a) => strFormat(s, [], a[0] instanceof PyDict ? (a[0] as PyDict).toObject() : (a[0] as any), getAttr, getItem),
  partition: (s, a) => {
    const i = (s as string).indexOf(a[0] as string);
    if (i < 0) return makeTuple([s, '', '']);
    return makeTuple([s.slice(0, i), a[0], s.slice(i + (a[0] as string).length)]);
  },
  rpartition: (s, a) => {
    const i = (s as string).lastIndexOf(a[0] as string);
    if (i < 0) return makeTuple(['', '', s]);
    return makeTuple([s.slice(0, i), a[0], s.slice(i + (a[0] as string).length)]);
  },
  removeprefix: (s, a) => ((s as string).startsWith(a[0] as string) ? s.slice((a[0] as string).length) : s),
  removesuffix: (s, a) => ((s as string).endsWith(a[0] as string) && (a[0] as string) ? s.slice(0, -(a[0] as string).length) : s),
  encode: (s) => new TextEncoder().encode(s),
  expandtabs: (s, a) => (s as string).replace(/\t/g, ' '.repeat((a[0] as number) ?? 8)),
  translate: (s, a) => {
    const table = a[0];
    return [...(s as string)].map((c) => {
      const code = c.codePointAt(0)!;
      let r: unknown;
      if (table instanceof PyDict) r = table.getOr(code, c);
      else r = c;
      if (r === null) return '';
      return typeof r === 'number' ? String.fromCodePoint(r) : (r as string);
    }).join('');
  },
};

function listSortKey(kw: Record<string, unknown>) {
  const key = kw.key as ((v: unknown) => unknown) | null | undefined;
  const reverse = truthy(kw.reverse);
  return (arr: unknown[]) => {
    const decorated = arr.map((v, i) => ({ v, k: key ? callValue(key, [v]) : v, i }));
    decorated.sort((a, b) => {
      const c = pyCompare(a.k, b.k);
      return (reverse ? -c : c) || a.i - b.i;
    });
    return decorated.map((d) => d.v);
  };
}

const LIST_METHODS: Methods = {
  append: (l, a) => {
    l.push(a[0]);
    return null;
  },
  extend: (l, a) => {
    l.push(...toList(a[0]));
    return null;
  },
  insert: (l, a) => {
    let i = a[0] as number;
    if (i < 0) i = Math.max(0, l.length + i);
    l.splice(i, 0, a[1]);
    return null;
  },
  pop: (l, a) => {
    if (!l.length) throw new PyException('IndexError', 'pop from empty list');
    let i = a.length ? (a[0] as number) : l.length - 1;
    if (i < 0) i += l.length;
    if (i < 0 || i >= l.length) throw new PyException('IndexError', 'pop index out of range');
    return l.splice(i, 1)[0];
  },
  remove: (l, a) => {
    const i = (l as unknown[]).findIndex((x) => pyEquals(x, a[0]));
    if (i < 0) throw valueError('list.remove(x): x not in list');
    l.splice(i, 1);
    return null;
  },
  index: (l, a) => {
    const i = (l as unknown[]).findIndex((x, j) => j >= ((a[1] as number) ?? 0) && pyEquals(x, a[0]));
    if (i < 0) throw valueError(`${pyRepr(a[0])} is not in list`);
    return i;
  },
  count: (l, a) => (l as unknown[]).filter((x) => pyEquals(x, a[0])).length,
  sort: (l, _a, k) => {
    const sorted = listSortKey(k)(l);
    l.splice(0, l.length, ...sorted);
    return null;
  },
  reverse: (l) => {
    l.reverse();
    return null;
  },
  clear: (l) => {
    l.length = 0;
    return null;
  },
  copy: (l) => [...l],
};

const TUPLE_METHODS: Methods = {
  index: LIST_METHODS.index,
  count: LIST_METHODS.count,
};

const DICT_METHODS: Methods = {
  get: (d: PyDict, a) => d.getOr(a[0], a.length > 1 ? a[1] : null),
  keys: (d: PyDict) => d.keys(),
  values: (d: PyDict) => d.values(),
  items: (d: PyDict) => d.entries().map((e) => makeTuple(e)),
  pop: (d: PyDict, a) => {
    if (d.has(a[0])) return d.delete(a[0]);
    if (a.length > 1) return a[1];
    throw new PyException('KeyError', pyRepr(a[0]), [a[0]]);
  },
  popitem: (d: PyDict) => {
    const e = d.entries();
    if (!e.length) throw new PyException('KeyError', 'popitem(): dictionary is empty');
    const last = e[e.length - 1];
    d.delete(last[0]);
    return makeTuple(last);
  },
  setdefault: (d: PyDict, a) => {
    if (!d.has(a[0])) d.set(a[0], a.length > 1 ? a[1] : null);
    return d.get(a[0]);
  },
  update: (d: PyDict, a, k) => {
    if (a.length) {
      const src = a[0];
      if (src instanceof PyDict) for (const [kk, v] of src.entries()) d.set(kk, v);
      else if (src !== null && typeof src === 'object' && !Array.isArray(src) && !(Symbol.iterator in (src as object))) {
        for (const [kk, v] of Object.entries(src as object)) d.set(kk, v);
      } else for (const pair of iterate(src)) {
        const p = toList(pair);
        d.set(p[0], p[1]);
      }
    }
    for (const [kk, v] of Object.entries(k)) d.set(kk, v);
    return null;
  },
  clear: (d: PyDict) => {
    d.clear();
    return null;
  },
  copy: (d: PyDict) => d.copy(),
};

const SET_METHODS: Methods = {
  add: (s: PySet, a) => {
    s.add(a[0]);
    return null;
  },
  remove: (s: PySet, a) => {
    if (!s.delete(a[0])) throw new PyException('KeyError', pyRepr(a[0]));
    return null;
  },
  discard: (s: PySet, a) => {
    s.delete(a[0]);
    return null;
  },
  pop: (s: PySet) => {
    const v = s.values()[0];
    if (v === undefined && s.size === 0) throw new PyException('KeyError', 'pop from an empty set');
    s.delete(v);
    return v;
  },
  clear: (s: PySet) => {
    s.clear();
    return null;
  },
  copy: (s: PySet) => new PySet(s),
  union: (s: PySet, a) => new PySet([...s, ...a.flatMap((x) => toList(x))]),
  update: (s: PySet, a) => {
    for (const x of a) for (const v of iterate(x)) s.add(v);
    return null;
  },
  intersection: (s: PySet, a) => {
    const others = a.map((x) => new PySet(iterate(x)));
    return new PySet(s.values().filter((v) => others.every((o) => o.has(v))));
  },
  difference: (s: PySet, a) => {
    const others = a.map((x) => new PySet(iterate(x)));
    return new PySet(s.values().filter((v) => !others.some((o) => o.has(v))));
  },
  symmetric_difference: (s: PySet, a) => binaryOp('^', s, new PySet(iterate(a[0]))),
  issubset: (s: PySet, a) => {
    const o = new PySet(iterate(a[0]));
    return s.values().every((v) => o.has(v));
  },
  issuperset: (s: PySet, a) => toList(a[0]).every((v) => s.has(v)),
  isdisjoint: (s: PySet, a) => !toList(a[0]).some((v) => s.has(v)),
};

const NUMBER_METHODS: Methods = {
  is_integer: (n) => Number.isInteger(n),
  bit_length: (n) => (n === 0 ? 0 : Math.abs(Math.trunc(n)).toString(2).length),
  conjugate: (n) => n,
  as_integer_ratio: (n) => {
    if (Number.isInteger(n)) return makeTuple([n, 1]);
    let d = 1;
    let x = n;
    while (!Number.isInteger(x)) {
      x *= 2;
      d *= 2;
    }
    return makeTuple([x, d]);
  },
  hex: (n) => n.toString(16),
};

const BYTES_METHODS: Methods = {
  decode: (b: Uint8Array, a) => new TextDecoder((a[0] as string) ?? 'utf-8').decode(b),
  hex: (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(''),
};

/** Attributes of numbers that are not methods. */
function numberAttr(n: number, name: string): unknown {
  if (name === 'real') return n;
  if (name === 'imag') return 0;
  if (name === 'numerator') return n;
  if (name === 'denominator') return 1;
  return undefined;
}

export function getAttr(obj: unknown, name: string): unknown {
  if (typeof obj === 'string') {
    const m = STR_METHODS[name];
    if (m) return method(obj, name, m);
  } else if (typeof obj === 'number' || typeof obj === 'boolean') {
    const v = numberAttr(Number(obj), name);
    if (v !== undefined) return v;
    const m = NUMBER_METHODS[name];
    if (m) return method(Number(obj), name, m);
  } else if (Array.isArray(obj)) {
    const m = (isTuple(obj) ? TUPLE_METHODS : LIST_METHODS)[name];
    if (m) return method(obj, name, m);
  } else if (obj instanceof PyDict) {
    const m = DICT_METHODS[name];
    if (m) return method(obj, name, m);
  } else if (obj instanceof PySet) {
    const m = SET_METHODS[name];
    if (m) return method(obj, name, m);
  } else if (obj instanceof Uint8Array) {
    const m = BYTES_METHODS[name];
    if (m) return method(obj, name, m);
  } else if (obj instanceof PyRange) {
    if (name === 'start' || name === 'stop' || name === 'step') return obj[name];
  } else if (obj instanceof PyException) {
    if (name === 'args') return makeTuple([...obj.args]);
  } else if (obj !== null && obj !== undefined && (typeof obj === 'object' || typeof obj === 'function')) {
    const o = obj as any;
    if (typeof o.__getattr__ === 'function') {
      const r = o.__getattr__(name);
      if (r !== undefined) return r;
    }
    if (name in o && !name.startsWith('__')) {
      const v = o[name];
      if (typeof v === 'function' && typeof obj === 'object' && !isClassValue(v) && !isPlainRecord(obj) && !Object.prototype.hasOwnProperty.call(obj, name)) {
        const bound = v.bind(obj);
        if (v[PY_NAME]) bound[PY_NAME] = v[PY_NAME];
        return bound;
      }
      return v;
    }
    // module namespaces with a default export
    if (o.default && typeof o.default === 'object' && name in o.default) {
      const v = o.default[name];
      return typeof v === 'function' && !isClassValue(v) ? v.bind(o.default) : v;
    }
    if (name === '__name__') return o[PY_NAME] ?? o.name ?? typeName(obj);
    if (name === '__class__') return { __name__: typeName(obj) };
    // plain JS records (e.g. generated rows) behave like dicts
    if (typeof obj === 'object' && isPlainRecord(obj) && DICT_METHODS[name]) return method(objectDictView(o), name, DICT_METHODS[name]);
  }
  throw new PyException('AttributeError', `'${typeName(obj)}' object has no attribute '${name}'`);
}

function isClassValue(v: unknown): boolean {
  return typeof v === 'function' && isClass(v);
}

export function setAttr(obj: unknown, name: string, value: unknown): void {
  if (obj !== null && (typeof obj === 'object' || typeof obj === 'function') && !Array.isArray(obj) && !(obj instanceof PyDict)) {
    (obj as any)[name] = value;
    return;
  }
  throw new PyException('AttributeError', `'${typeName(obj)}' object attribute '${name}' is read-only`);
}

export function hasAttr(obj: unknown, name: string): boolean {
  try {
    getAttr(obj, name);
    return true;
  } catch (e) {
    if (e instanceof PyException && e.pyType === 'AttributeError') return false;
    throw e;
  }
}

export { formatValue, hashKey, pyLen, KWARGS };

function isPlainRecord(o: object): boolean {
  const proto = Object.getPrototypeOf(o);
  return proto === Object.prototype || proto === null;
}

/** A PyDict-compatible live view over a plain JS object. */
function objectDictView(o: Record<string, unknown>): PyDict {
  const key = (k: unknown) => (typeof k === 'string' ? k : pyStr(k));
  const view = {
    get size() {
      return Object.keys(o).length;
    },
    has: (k: unknown) => Object.prototype.hasOwnProperty.call(o, key(k)),
    get: (k: unknown) => {
      if (!Object.prototype.hasOwnProperty.call(o, key(k))) throw new PyException('KeyError', pyRepr(k), [k]);
      return o[key(k)];
    },
    getOr: (k: unknown, d: unknown) => (Object.prototype.hasOwnProperty.call(o, key(k)) ? o[key(k)] : d),
    set: (k: unknown, v: unknown) => {
      o[key(k)] = v;
    },
    delete: (k: unknown) => {
      const kk = key(k);
      if (!Object.prototype.hasOwnProperty.call(o, kk)) throw new PyException('KeyError', pyRepr(k), [k]);
      const v = o[kk];
      delete o[kk];
      return v;
    },
    clear: () => {
      for (const k of Object.keys(o)) delete o[k];
    },
    keys: () => Object.keys(o),
    values: () => Object.values(o),
    entries: () => Object.entries(o),
    copy: () => PyDict.fromObject(o),
    [Symbol.iterator]: () => Object.keys(o)[Symbol.iterator](),
  };
  return view as unknown as PyDict;
}
