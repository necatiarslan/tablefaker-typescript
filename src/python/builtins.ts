/**
 * Python builtins (len, range, int, sorted, isinstance...) and the registry of
 * standard-library modules available to `import`.
 */
import { formatValue } from './format.js';
import { SliceObj, binaryOp, callValue, getAttr, hasAttr, setAttr } from './runtime.js';
import {
  EXCEPTION_NAMES,
  PY_NAME,
  PyDict,
  PyException,
  PyRange,
  PySet,
  bindParams,
  floatRepr,
  hashKey,
  isTuple,
  iterate,
  makeTuple,
  pyCompare,
  pyEquals,
  pyLen,
  pyRepr,
  pyRound,
  pyStr,
  pyfn,
  splitKwargs,
  toList,
  truthy,
  typeError,
  typeName,
  valueError,
} from './values.js';
import { PyDate, PyDateTime, PyTime, PyTimedelta, createDatetimeModule } from './modules/datetime.js';
import { PyRandom, createRandomModule } from './modules/random.js';
import { createDateutilModule,
  createCalendarModule,
  createCollectionsModule,
  createItertoolsModule,
  createFunctoolsModule, createDecimalModule, createJsonModule, createMathModule, createReModule, createStringModule, createTimeModule, createUuidModule } from './modules/misc.js';

function named<T extends (...a: any[]) => any>(fn: T, name: string): T {
  (fn as any)[PY_NAME] = name;
  Object.defineProperty(fn, 'name', { value: name });
  return fn;
}

function makeType(name: string, ctor: (...raw: unknown[]) => unknown, check: (v: unknown) => boolean) {
  const t = named(ctor, name) as any;
  t.__name__ = name;
  t.__instancecheck__ = check;
  return t;
}

function toNumber(v: unknown, fn: string): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  throw typeError(`${fn}: expected a number, got '${typeName(v)}'`);
}

export function pyInt(v: unknown, base?: unknown): number {
  if (base !== undefined && base !== null) {
    if (typeof v !== 'string') throw typeError("int() can't convert non-string with explicit base");
    let s = v.trim().replace(/_/g, '').toLowerCase();
    let b = base as number;
    let sign = 1;
    if (s.startsWith('-')) {
      sign = -1;
      s = s.slice(1);
    } else if (s.startsWith('+')) s = s.slice(1);
    if (b === 0) {
      if (s.startsWith('0x')) b = 16;
      else if (s.startsWith('0o')) b = 8;
      else if (s.startsWith('0b')) b = 2;
      else b = 10;
    }
    if (b === 16) s = s.replace(/^0x/, '');
    if (b === 8) s = s.replace(/^0o/, '');
    if (b === 2) s = s.replace(/^0b/, '');
    const digits = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, b);
    if (!s || [...s].some((c) => !digits.includes(c))) throw valueError(`invalid literal for int() with base ${base}: ${pyRepr(v)}`);
    return sign * parseInt(s, b);
  }
  if (v === undefined) return 0;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new PyException(Number.isNaN(v) ? 'ValueError' : 'OverflowError', 'cannot convert float to integer');
    return Math.trunc(v);
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') {
    const s = v.trim().replace(/_/g, '');
    if (!/^[+-]?\d+$/.test(s)) throw valueError(`invalid literal for int() with base 10: ${pyRepr(v)}`);
    return parseInt(s, 10);
  }
  if (v !== null && typeof v === 'object') {
    if (typeof (v as any).__int__ === 'function') return (v as any).__int__();
    if (typeof (v as any).__index__ === 'function') return (v as any).__index__();
  }
  throw typeError(`int() argument must be a string, a bytes-like object or a real number, not '${typeName(v)}'`);
}

export function pyFloat(v: unknown): number {
  if (v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') {
    const s = v.trim().replace(/_/g, '').toLowerCase();
    if (/^[+-]?(inf|infinity)$/.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(s)) return NaN;
    if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(s)) throw valueError(`could not convert string to float: ${pyRepr(v)}`);
    return parseFloat(s);
  }
  if (v !== null && typeof v === 'object' && typeof (v as any).__float__ === 'function') return (v as any).__float__();
  throw typeError(`float() argument must be a string or a real number, not '${typeName(v)}'`);
}

function minMax(name: string, sign: number) {
  return named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const key = kw.key as ((v: unknown) => unknown) | null | undefined;
    const items = args.length === 1 ? toList(args[0]) : args;
    if (!items.length) {
      if ('default' in kw) return kw.default;
      throw valueError(`${name}() arg is an empty sequence`);
    }
    let best = items[0];
    let bestKey = key ? callValue(key, [best]) : best;
    for (let i = 1; i < items.length; i++) {
      const k = key ? callValue(key, [items[i]]) : items[i];
      if (pyCompare(k, bestKey) * sign > 0) {
        best = items[i];
        bestKey = k;
      }
    }
    return best;
  }, name);
}

function sortedImpl(it: unknown, key: unknown, reverse: unknown): unknown[] {
  const arr = toList(it).map((v, i) => ({ v, k: key ? callValue(key, [v]) : v, i }));
  const rev = truthy(reverse);
  arr.sort((a, b) => {
    const c = pyCompare(a.k, b.k);
    return (rev ? -c : c) || a.i - b.i;
  });
  return arr.map((x) => x.v);
}

function isInstance(obj: unknown, cls: unknown): boolean {
  if (Array.isArray(cls)) return cls.some((c) => isInstance(obj, c));
  if (cls === null || cls === undefined) return false;
  const c = cls as any;
  if (typeof c.__instancecheck__ === 'function') return !!c.__instancecheck__(obj);
  if (c.__exc_name__) return obj instanceof PyException && obj.isInstance(c.__exc_name__);
  if (typeof c === 'function') {
    try {
      return obj instanceof c;
    } catch {
      return false;
    }
  }
  return false;
}

/** Python iterator wrapper so that next() works on any iterable. */
function pyIter(v: unknown): Iterator<unknown> & Iterable<unknown> {
  if (v !== null && typeof v === 'object' && typeof (v as any).next === 'function' && typeof (v as any)[Symbol.iterator] === 'function') {
    return v as Iterator<unknown> & Iterable<unknown>;
  }
  const it = iterate(v)[Symbol.iterator]();
  return Object.assign(it, { [Symbol.iterator]() { return it; } }) as Iterator<unknown> & Iterable<unknown>;
}

const intType = makeType('int', (...raw) => {
  const [a, k] = splitKwargs(raw);
  const p = bindParams('int', [['x', undefined], ['base', null]], a, k);
  return pyInt(p.x, p.base);
}, (v) => (typeof v === 'number' && Number.isInteger(v)) || typeof v === 'boolean' || typeof v === 'bigint');

const floatType = makeType('float', (v?: unknown) => pyFloat(v), (v) => typeof v === 'number');
const strType = makeType('str', (...raw) => {
  const [a] = splitKwargs(raw);
  if (!a.length) return '';
  if (a[0] instanceof Uint8Array && a.length > 1) return new TextDecoder(String(a[1])).decode(a[0]);
  return pyStr(a[0]);
}, (v) => typeof v === 'string');
const boolType = makeType('bool', (v?: unknown) => truthy(v), (v) => typeof v === 'boolean');
const listType = makeType('list', (v?: unknown) => (v === undefined ? [] : toList(v)), (v) => Array.isArray(v) && !isTuple(v));
const tupleType = makeType('tuple', (v?: unknown) => makeTuple(v === undefined ? [] : toList(v)), (v) => isTuple(v));
const dictType = makeType('dict', (...raw) => {
  const [a, k] = splitKwargs(raw);
  const d = new PyDict();
  if (a.length) {
    const src = a[0];
    if (src instanceof PyDict) for (const [kk, vv] of src.entries()) d.set(kk, vv);
    else if (src !== null && typeof src === 'object' && !Array.isArray(src) && !(Symbol.iterator in (src as object))) {
      for (const [kk, vv] of Object.entries(src as object)) d.set(kk, vv);
    } else {
      for (const pair of iterate(src)) {
        const p = toList(pair);
        if (p.length !== 2) throw valueError('dictionary update sequence element has wrong length');
        d.set(p[0], p[1]);
      }
    }
  }
  for (const [kk, vv] of Object.entries(k)) d.set(kk, vv);
  return d;
}, (v) => v instanceof PyDict);
const setType = makeType('set', (v?: unknown) => new PySet(v === undefined ? [] : iterate(v)), (v) => v instanceof PySet && !v.frozen);
const frozensetType = makeType('frozenset', (v?: unknown) => {
  const s = new PySet(v === undefined ? [] : iterate(v));
  s.frozen = true;
  return s;
}, (v) => v instanceof PySet && v.frozen);
const bytesType = makeType('bytes', (v?: unknown, enc?: unknown) => {
  if (v === undefined) return new Uint8Array();
  if (typeof v === 'string') return new TextEncoder().encode(v);
  if (typeof v === 'number') return new Uint8Array(v);
  void enc;
  return Uint8Array.from(toList(v) as number[]);
}, (v) => v instanceof Uint8Array);
const rangeType = makeType('range', (...a: unknown[]) => {
  const n = a.map((x) => pyInt(x));
  if (n.length === 1) return new PyRange(0, n[0], 1);
  return new PyRange(n[0], n[1], n[2] ?? 1);
}, (v) => v instanceof PyRange);
const objectType = makeType('object', () => ({}), () => true);
const noneType = makeType('NoneType', () => null, (v) => v === null || v === undefined);

const TYPES_BY_NAME: Record<string, unknown> = {
  int: intType,
  float: floatType,
  str: strType,
  bool: boolType,
  list: listType,
  tuple: tupleType,
  dict: dictType,
  set: setType,
  frozenset: frozensetType,
  bytes: bytesType,
  range: rangeType,
  NoneType: noneType,
};

const typeFn = makeType('type', (v: unknown) => {
  const n = typeName(v);
  if (n in TYPES_BY_NAME) return TYPES_BY_NAME[n];
  if (v instanceof PyDateTime) return { __name__: 'datetime', __instancecheck__: (x: unknown) => x instanceof PyDateTime };
  if (v instanceof PyDate) return { __name__: 'date', __instancecheck__: (x: unknown) => x instanceof PyDate && !(x instanceof PyDateTime) };
  if (v instanceof PyTime) return { __name__: 'time', __instancecheck__: (x: unknown) => x instanceof PyTime };
  if (v instanceof PyTimedelta) return { __name__: 'timedelta', __instancecheck__: (x: unknown) => x instanceof PyTimedelta };
  return { __name__: n, __repr__: () => `<class '${n}'>` };
}, () => false);

function makeException(name: string) {
  const cls = named((...args: unknown[]) => {
    const [a] = splitKwargs(args);
    return new PyException(name, a.length ? pyStr(a[0]) : '', a);
  }, name) as any;
  cls.__exc_name__ = name;
  cls.__name__ = name;
  return cls;
}

export function createBuiltins(print: (s: string) => void = (s) => process.stdout.write(s + '\n')): Record<string, unknown> {
  const b: Record<string, unknown> = {
    ...TYPES_BY_NAME,
    object: objectType,
    type: typeFn,
    len: named((v: unknown) => pyLen(v), 'len'),
    abs: named((v: unknown) => {
      if (v !== null && typeof v === 'object' && typeof (v as any).__abs__ === 'function') return (v as any).__abs__();
      return Math.abs(toNumber(v, 'abs'));
    }, 'abs'),
    round: pyfn('round', ['number', ['ndigits', null]], ({ number, ndigits }) => {
      if (number !== null && typeof number === 'object' && typeof number.__round__ === 'function') return number.__round__(ndigits);
      return pyRound(toNumber(number, 'round'), ndigits);
    }),
    min: minMax('min', -1),
    max: minMax('max', 1),
    sum: pyfn('sum', ['iterable', ['start', 0]], ({ iterable, start }) => {
      let acc: unknown = start;
      for (const v of iterate(iterable)) {
        if (typeof acc === 'number' && typeof v === 'number') acc = acc + v;
        else acc = binaryOp('+', acc, v);
      }
      return acc;
    }),
    sorted: pyfn('sorted', ['iterable', ['key', null], ['reverse', false]], ({ iterable, key, reverse }) => sortedImpl(iterable, key, reverse)),
    reversed: named((v: unknown) => toList(v).reverse(), 'reversed'),
    enumerate: pyfn('enumerate', ['iterable', ['start', 0]], ({ iterable, start }) => {
      let i = start as number;
      return (function* () {
        for (const v of iterate(iterable)) yield makeTuple([i++, v]);
      })();
    }),
    zip: named((...raw: unknown[]) => {
      const [its, kw] = splitKwargs(raw);
      const lists = its.map((x) => toList(x));
      if (kw.strict && new Set(lists.map((l) => l.length)).size > 1) throw valueError('zip() arguments have different lengths');
      const n = lists.length ? Math.min(...lists.map((l) => l.length)) : 0;
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(makeTuple(lists.map((l) => l[i])));
      return out;
    }, 'zip'),
    map: named((fn: unknown, ...its: unknown[]) => {
      const lists = its.map((x) => toList(x));
      const n = Math.min(...lists.map((l) => l.length));
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(callValue(fn, lists.map((l) => l[i])));
      return out;
    }, 'map'),
    filter: named((fn: unknown, it: unknown) => toList(it).filter((v) => truthy(fn === null ? v : callValue(fn, [v]))), 'filter'),
    any: named((it: unknown) => {
      for (const v of iterate(it)) if (truthy(v)) return true;
      return false;
    }, 'any'),
    all: named((it: unknown) => {
      for (const v of iterate(it)) if (!truthy(v)) return false;
      return true;
    }, 'all'),
    divmod: named((a: number, c: number) => {
      const q = Math.floor(a / c);
      return makeTuple([q, a - q * c]);
    }, 'divmod'),
    pow: named((x: number, y: number, mod?: number) => {
      if (mod === undefined || mod === null) return x ** y;
      let result = 1n;
      let base = BigInt(x) % BigInt(mod);
      let e = BigInt(y);
      const m = BigInt(mod);
      while (e > 0n) {
        if (e & 1n) result = (result * base) % m;
        base = (base * base) % m;
        e >>= 1n;
      }
      return Number(result);
    }, 'pow'),
    chr: named((n: number) => String.fromCodePoint(n), 'chr'),
    ord: named((s: string) => {
      if (typeof s !== 'string' || [...s].length !== 1) throw typeError('ord() expected a character');
      return s.codePointAt(0)!;
    }, 'ord'),
    hex: named((n: number) => (n < 0 ? '-0x' + (-n).toString(16) : '0x' + n.toString(16)), 'hex'),
    oct: named((n: number) => (n < 0 ? '-0o' + (-n).toString(8) : '0o' + n.toString(8)), 'oct'),
    bin: named((n: number) => (n < 0 ? '-0b' + (-n).toString(2) : '0b' + n.toString(2)), 'bin'),
    repr: named((v: unknown) => pyRepr(v), 'repr'),
    ascii: named((v: unknown) => pyRepr(v).replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')), 'ascii'),
    format: named((v: unknown, spec = '') => formatValue(v, spec), 'format'),
    print: named((...raw: unknown[]) => {
      const [a, k] = splitKwargs(raw);
      const sep = k.sep === undefined || k.sep === null ? ' ' : String(k.sep);
      print(a.map(pyStr).join(sep));
      return null;
    }, 'print'),
    hash: named((v: unknown) => {
      const h = hashKey(v);
      if (typeof h === 'number') return Math.trunc(h);
      let x = 0;
      for (const c of String(h)) x = (Math.imul(x, 31) + c.charCodeAt(0)) | 0;
      return x;
    }, 'hash'),
    id: named((() => {
      const ids = new WeakMap<object, number>();
      let next = 1;
      return (v: unknown) => {
        if (v === null || typeof v !== 'object') return typeof v === 'number' ? v : 0;
        if (!ids.has(v)) ids.set(v, next++);
        return ids.get(v);
      };
    })(), 'id'),
    iter: named((v: unknown) => pyIter(v), 'iter'),
    next: named((it: unknown, ...def: unknown[]) => {
      const r = (it as Iterator<unknown>).next();
      if (r.done) {
        if (def.length) return def[0];
        throw new PyException('StopIteration', '');
      }
      return r.value;
    }, 'next'),
    callable: named((v: unknown) => typeof v === 'function' || (v !== null && typeof v === 'object' && typeof (v as any).__call__ === 'function'), 'callable'),
    getattr: named((o: unknown, name: string, ...def: unknown[]) => {
      try {
        return getAttr(o, name);
      } catch (e) {
        if (def.length && e instanceof PyException && e.pyType === 'AttributeError') return def[0];
        throw e;
      }
    }, 'getattr'),
    setattr: named((o: unknown, name: string, v: unknown) => {
      setAttr(o, name, v);
      return null;
    }, 'setattr'),
    hasattr: named((o: unknown, name: string) => hasAttr(o, name), 'hasattr'),
    isinstance: named((o: unknown, cls: unknown) => isInstance(o, cls), 'isinstance'),
    issubclass: named((a: unknown, c: unknown) => a === c, 'issubclass'),
    slice: named((a: number | null, c?: number | null, d?: number | null) => (c === undefined ? new SliceObj(null, a, null) : new SliceObj(a, c, d ?? null)), 'slice'),
    vars: named((o: unknown) => PyDict.fromObject({ ...(o as object) }), 'vars'),
    NotImplemented: null,
    Ellipsis: null,
  };
  for (const name of EXCEPTION_NAMES) b[name] = makeException(name);
  b.RecursionError = makeException('RecursionError');
  return b;
}

// ---------------------------------------------------------------------------
// Standard library registry
// ---------------------------------------------------------------------------

export interface Stdlib {
  random: PyRandom & Record<string, unknown>;
  get(name: string): unknown | undefined;
}

export function createStdlib(random?: PyRandom & Record<string, unknown>): Stdlib {
  const rnd = random ?? createRandomModule();
  const cache = new Map<string, unknown>();
  const factories: Record<string, () => unknown> = {
    random: () => rnd,
    datetime: createDatetimeModule,
    math: createMathModule,
    string: createStringModule,
    json: createJsonModule,
    re: createReModule,
    time: createTimeModule,
    uuid: () => createUuidModule(() => rnd.random()),
    decimal: createDecimalModule,
    dateutil: createDateutilModule,
    calendar: createCalendarModule,
    collections: createCollectionsModule,
    itertools: createItertoolsModule,
    functools: createFunctoolsModule,
  };
  return {
    random: rnd,
    get(name: string) {
      if (cache.has(name)) return cache.get(name);
      const parts = name.split('.');
      const f = factories[parts[0]];
      if (!f) return undefined;
      let mod = cache.get(parts[0]);
      if (mod === undefined) {
        mod = f();
        cache.set(parts[0], mod);
      }
      for (const p of parts.slice(1)) {
        mod = (mod as any)?.[p];
        if (mod === undefined) return undefined;
      }
      cache.set(name, mod);
      return mod;
    },
  };
}

export { floatRepr, pyEquals };
