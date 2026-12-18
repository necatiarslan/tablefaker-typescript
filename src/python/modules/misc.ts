/**
 * Smaller standard-library modules: math, string, json, re, time, uuid,
 * decimal, and a `dateutil` subset (easter, relativedelta, parser).
 */
import { randomUUID, createHash } from 'node:crypto';
import { callValue } from '../runtime.js';
import {
  NOT_IMPLEMENTED,
  PY_NAME,
  PyDict,
  PyException,
  PySet,
  bindParams,
  iterate,
  makeTuple,
  pyRound,
  pyfn,
  splitKwargs,
  toJs,
  toList,
  typeError,
  valueError,
} from '../values.js';
import { DAY_ABBR, DAY_NAMES, MONTH_ABBR, MONTH_NAMES, PyDate, PyDateTime, PyTimedelta, PyTimezone, daysInMonth, fromIsoFormat, isLeap, strptime, UTC } from './datetime.js';

function named<T extends (...a: any[]) => any>(fn: T, name: string): T {
  (fn as any)[PY_NAME] = name;
  return fn;
}

// ---------------------------------------------------------------------------
// math
// ---------------------------------------------------------------------------

function domainError(): PyException {
  return valueError('math domain error');
}

function factorial(n: number): number {
  if (!Number.isInteger(n) || n < 0) throw valueError('factorial() only accepts non-negative integral values');
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function gcd2(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

export function createMathModule(): Record<string, unknown> {
  const m: Record<string, unknown> = {
    __name__: 'math',
    pi: Math.PI,
    e: Math.E,
    tau: 2 * Math.PI,
    inf: Infinity,
    nan: NaN,
    sqrt: named((x: number) => {
      if (x < 0) throw domainError();
      return Math.sqrt(x);
    }, 'sqrt'),
    isqrt: named((x: number) => Math.floor(Math.sqrt(x)), 'isqrt'),
    cbrt: named((x: number) => Math.cbrt(x), 'cbrt'),
    exp: named((x: number) => Math.exp(x), 'exp'),
    exp2: named((x: number) => 2 ** x, 'exp2'),
    expm1: named((x: number) => Math.expm1(x), 'expm1'),
    log: named((x: number, base?: number) => {
      if (x <= 0) throw domainError();
      return base === undefined ? Math.log(x) : Math.log(x) / Math.log(base);
    }, 'log'),
    log10: named((x: number) => {
      if (x <= 0) throw domainError();
      return Math.log10(x);
    }, 'log10'),
    log2: named((x: number) => {
      if (x <= 0) throw domainError();
      return Math.log2(x);
    }, 'log2'),
    log1p: named((x: number) => Math.log1p(x), 'log1p'),
    pow: named((x: number, y: number) => x ** y, 'pow'),
    floor: named((x: number) => Math.floor(x), 'floor'),
    ceil: named((x: number) => Math.ceil(x), 'ceil'),
    trunc: named((x: number) => Math.trunc(x), 'trunc'),
    fabs: named((x: number) => Math.abs(x), 'fabs'),
    fmod: named((x: number, y: number) => x % y, 'fmod'),
    modf: named((x: number) => makeTuple([x - Math.trunc(x), Math.trunc(x)]), 'modf'),
    copysign: named((x: number, y: number) => (Math.sign(y) < 0 || Object.is(y, -0) ? -Math.abs(x) : Math.abs(x)), 'copysign'),
    factorial: named(factorial, 'factorial'),
    gcd: named((...xs: number[]) => xs.reduce((a, b) => gcd2(a, b), 0), 'gcd'),
    lcm: named((...xs: number[]) => xs.reduce((a, b) => (a && b ? Math.abs(a * b) / gcd2(a, b) : 0), 1), 'lcm'),
    comb: named((n: number, k: number) => (k < 0 || k > n ? 0 : Math.round(factorial(n) / (factorial(k) * factorial(n - k)))), 'comb'),
    perm: named((n: number, k?: number) => {
      const kk = k ?? n;
      return kk < 0 || kk > n ? 0 : Math.round(factorial(n) / factorial(n - kk));
    }, 'perm'),
    prod: pyfn('prod', ['iterable'], ({ iterable }) => toList(iterable).reduce((a: number, b) => a * (b as number), 1), { varkw: true }),
    fsum: named((it: unknown) => toList(it).reduce((a: number, b) => a + (b as number), 0), 'fsum'),
    sin: named(Math.sin, 'sin'),
    cos: named(Math.cos, 'cos'),
    tan: named(Math.tan, 'tan'),
    asin: named(Math.asin, 'asin'),
    acos: named(Math.acos, 'acos'),
    atan: named(Math.atan, 'atan'),
    atan2: named(Math.atan2, 'atan2'),
    sinh: named(Math.sinh, 'sinh'),
    cosh: named(Math.cosh, 'cosh'),
    tanh: named(Math.tanh, 'tanh'),
    asinh: named(Math.asinh, 'asinh'),
    acosh: named(Math.acosh, 'acosh'),
    atanh: named(Math.atanh, 'atanh'),
    hypot: named((...xs: number[]) => Math.hypot(...xs), 'hypot'),
    dist: named((p: unknown, q: unknown) => {
      const a = toList(p) as number[];
      const b = toList(q) as number[];
      return Math.hypot(...a.map((v, i) => v - b[i]));
    }, 'dist'),
    degrees: named((x: number) => (x * 180) / Math.PI, 'degrees'),
    radians: named((x: number) => (x * Math.PI) / 180, 'radians'),
    isnan: named((x: number) => Number.isNaN(x), 'isnan'),
    isinf: named((x: number) => x === Infinity || x === -Infinity, 'isinf'),
    isfinite: named((x: number) => Number.isFinite(x), 'isfinite'),
    isclose: pyfn('isclose', ['a', 'b', ['rel_tol', 1e-9], ['abs_tol', 0.0]], ({ a, b, rel_tol, abs_tol }) => {
      if (a === b) return true;
      return Math.abs(a - b) <= Math.max(rel_tol * Math.max(Math.abs(a), Math.abs(b)), abs_tol);
    }),
    erf: named((x: number) => {
      // Abramowitz-Stegun approximation
      const t = 1 / (1 + 0.3275911 * Math.abs(x));
      const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
      return x >= 0 ? y : -y;
    }, 'erf'),
    gamma: named((x: number) => gammaFn(x), 'gamma'),
    lgamma: named((x: number) => Math.log(Math.abs(gammaFn(x))), 'lgamma'),
  };
  m.erfc = named((x: number) => 1 - (m.erf as (x: number) => number)(x), 'erfc');
  return m;
}

function gammaFn(x: number): number {
  if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gammaFn(1 - x));
  const g = 7;
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return Math.sqrt(2 * Math.PI) * t ** (x + 0.5) * Math.exp(-t) * a;
}

// ---------------------------------------------------------------------------
// string
// ---------------------------------------------------------------------------

export function createStringModule(): Record<string, unknown> {
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const upper = lower.toUpperCase();
  const digits = '0123456789';
  const punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
  const whitespace = ' \t\n\r\x0b\x0c';
  return {
    __name__: 'string',
    ascii_lowercase: lower,
    ascii_uppercase: upper,
    ascii_letters: lower + upper,
    digits,
    hexdigits: digits + 'abcdef' + 'ABCDEF',
    octdigits: '01234567',
    punctuation,
    whitespace,
    printable: digits + lower + upper + punctuation + whitespace,
    capwords: named((s: string, sep?: string | null) => {
      const parts = sep ? s.split(sep) : s.trim().split(/\s+/);
      return parts.map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w)).join(sep ?? ' ');
    }, 'capwords'),
  };
}

// ---------------------------------------------------------------------------
// json
// ---------------------------------------------------------------------------

function fromJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fromJson);
  if (v !== null && typeof v === 'object') return PyDict.fromEntries(Object.entries(v).map(([k, x]) => [k, fromJson(x)]));
  return v;
}

export function createJsonModule(): Record<string, unknown> {
  return {
    __name__: 'json',
    dumps: pyfn('dumps', ['obj'], (p) => {
      const kw = p['**kwargs'] as Record<string, unknown>;
      const indent = kw.indent as number | undefined | null;
      const sortKeys = !!kw.sort_keys;
      const replacer = (_k: string, v: unknown) => {
        if (sortKeys && v && typeof v === 'object' && !Array.isArray(v)) {
          return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));
        }
        return v;
      };
      const js = JSON.stringify(toJs(p.obj), replacer, indent ?? undefined);
      return indent === undefined || indent === null ? js.replace(/,(?=["\d\-{[tfn])/g, ', ').replace(/":(?=\S)/g, '": ') : js;
    }, { varkw: true }),
    loads: named((s: string) => fromJson(JSON.parse(s)), 'loads'),
  };
}

// ---------------------------------------------------------------------------
// re (JavaScript regex engine with Python-style API)
// ---------------------------------------------------------------------------

function toJsRegex(pattern: string, flags = 0): RegExp {
  let f = 'u';
  if (flags & 2) f += 'i';
  if (flags & 8) f += 'm';
  if (flags & 16) f += 's';
  const src = pattern.replace(/\(\?P<(\w+)>/g, '(?<$1>').replace(/\(\?P=(\w+)\)/g, '\\k<$1>').replace(/\\A/g, '^').replace(/\\Z/g, '$');
  return new RegExp(src, f);
}

class PyMatch {
  readonly __class_name__ = 're.Match';
  constructor(private readonly m: RegExpExecArray) {}
  group = named((...idx: unknown[]) => {
    if (idx.length === 0) return this.m[0];
    const get = (i: unknown) => (typeof i === 'string' ? this.m.groups?.[i] : this.m[i as number]) ?? null;
    if (idx.length === 1) return get(idx[0]);
    return makeTuple(idx.map(get));
  }, 'group');
  groups = named(() => makeTuple(this.m.slice(1).map((x) => x ?? null)), 'groups');
  groupdict = named(() => PyDict.fromObject({ ...(this.m.groups ?? {}) }), 'groupdict');
  start = named(() => this.m.index, 'start');
  end = named(() => this.m.index + this.m[0].length, 'end');
  span = named(() => makeTuple([this.m.index, this.m.index + this.m[0].length]), 'span');
  __getitem__(i: unknown) {
    return this.group(i);
  }
  __bool__() {
    return true;
  }
}

export function createReModule(): Record<string, unknown> {
  const match = (pattern: string, s: string, flags = 0, anchorEnd = false, anchorStart = true) => {
    const re = toJsRegex(pattern, flags);
    const sticky = new RegExp(anchorEnd ? `(?:${re.source})$` : re.source, re.flags + (anchorStart ? 'y' : 'g'));
    const m = sticky.exec(s);
    if (!m) return null;
    if (anchorEnd && m[0].length + m.index !== s.length) return null;
    return new PyMatch(m);
  };
  const compiled = (pattern: string, flags = 0) => ({
    __class_name__: 're.Pattern',
    pattern,
    match: named((s: string) => match(pattern, s, flags), 'match'),
    fullmatch: named((s: string) => match(pattern, s, flags, true), 'fullmatch'),
    search: named((s: string) => match(pattern, s, flags, false, false), 'search'),
    findall: named((s: string) => mod.findall(pattern, s, flags), 'findall'),
    sub: named((repl: unknown, s: string, count = 0) => mod.sub(pattern, repl, s, count, flags), 'sub'),
    split: named((s: string) => mod.split(pattern, s, 0, flags), 'split'),
  });
  const mod: Record<string, any> = {
    __name__: 're',
    IGNORECASE: 2,
    I: 2,
    MULTILINE: 8,
    M: 8,
    DOTALL: 16,
    S: 16,
    compile: named(compiled, 'compile'),
    match: named((p: string, s: string, flags = 0) => match(p, s, flags), 'match'),
    fullmatch: named((p: string, s: string, flags = 0) => match(p, s, flags, true), 'fullmatch'),
    search: named((p: string, s: string, flags = 0) => match(p, s, flags, false, false), 'search'),
    findall: named((p: string, s: string, flags = 0) => {
      const re = new RegExp(toJsRegex(p, flags).source, toJsRegex(p, flags).flags + 'g');
      return [...s.matchAll(re)].map((m) => (m.length === 1 ? m[0] : m.length === 2 ? m[1] ?? '' : makeTuple(m.slice(1).map((x) => x ?? ''))));
    }, 'findall'),
    sub: named((p: string, repl: unknown, s: string, count = 0, flags = 0) => {
      const base = toJsRegex(p, flags);
      const re = new RegExp(base.source, base.flags + 'g');
      let n = 0;
      return s.replace(re, (...args: any[]) => {
        if (count && n >= count) return args[0];
        n++;
        if (typeof repl === 'function') {
          const groups = args.slice(0, -2).filter((x) => typeof x === 'string' || x === undefined);
          const m = Object.assign([...groups], { index: args[args.length - 2], input: s }) as unknown as RegExpExecArray;
          return String(callValue(repl, [new PyMatch(m)]));
        }
        return (repl as string).replace(/\\(\d+)|\\g<(\w+)>/g, (_x, d, g) => (d ? args[parseInt(d, 10)] ?? '' : g ? (/^\d+$/.test(g) ? args[parseInt(g, 10)] : args[args.length - 1]?.[g]) ?? '' : ''));
      });
    }, 'sub'),
    split: named((p: string, s: string, maxsplit = 0, flags = 0) => {
      const parts = s.split(toJsRegex(p, flags));
      return maxsplit ? [...parts.slice(0, maxsplit), parts.slice(maxsplit).join('')] : parts.map((x) => x ?? null);
    }, 'split'),
    escape: named((s: string) => s.replace(/[.*+?^${}()|[\]\\\-#&~ ]/g, '\\$&'), 'escape'),
  };
  return mod;
}

// ---------------------------------------------------------------------------
// time
// ---------------------------------------------------------------------------

export function createTimeModule(): Record<string, unknown> {
  return {
    __name__: 'time',
    time: named(() => Date.now() / 1000, 'time'),
    time_ns: named(() => BigInt(Date.now()) * 1_000_000n, 'time_ns'),
    monotonic: named(() => performance.now() / 1000, 'monotonic'),
    perf_counter: named(() => performance.now() / 1000, 'perf_counter'),
    sleep: named((_s: number) => null, 'sleep'),
    strftime: named((fmt: string, t?: unknown) => {
      const dt = t instanceof PyDate ? t : PyDateTime.now();
      return (dt as PyDate).strftime(fmt);
    }, 'strftime'),
  };
}

// ---------------------------------------------------------------------------
// uuid
// ---------------------------------------------------------------------------

class PyUUID {
  readonly __class_name__ = 'UUID';
  constructor(readonly hex: string) {}
  __str__() {
    const h = this.hex;
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  __repr__() {
    return `UUID('${this.__str__()}')`;
  }
  __eq__(o: unknown) {
    return o instanceof PyUUID && o.hex === this.hex;
  }
  __hash__() {
    return 'uuid' + this.hex;
  }
  toString() {
    return this.__str__();
  }
  toJSON() {
    return this.__str__();
  }
  get int() {
    return BigInt('0x' + this.hex);
  }
  get version() {
    return parseInt(this.hex[12], 16);
  }
}

export { PyUUID };

export function createUuidModule(rand?: () => number): Record<string, unknown> {
  const hexFromRandom = () => {
    if (!rand) return randomUUID().replace(/-/g, '');
    let h = '';
    for (let i = 0; i < 32; i++) h += Math.floor(rand() * 16).toString(16);
    // set version 4 and variant bits
    return h.slice(0, 12) + '4' + h.slice(13, 16) + ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16) + h.slice(17);
  };
  const nameBased = (version: number, algo: string) =>
    named((namespace: PyUUID, name: string) => {
      const bytes = Buffer.concat([Buffer.from(namespace.hex, 'hex'), Buffer.from(name, 'utf8')]);
      const h = createHash(algo).update(bytes).digest('hex').slice(0, 32);
      return new PyUUID(h.slice(0, 12) + String(version) + h.slice(13, 16) + ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16) + h.slice(17));
    }, `uuid${version}`);
  return {
    __name__: 'uuid',
    UUID: named((s: string) => new PyUUID(String(s).replace(/[{}-]/g, '').toLowerCase()), 'UUID'),
    uuid4: named(() => new PyUUID(hexFromRandom()), 'uuid4'),
    uuid1: named(() => new PyUUID(hexFromRandom()), 'uuid1'),
    uuid3: nameBased(3, 'md5'),
    uuid5: nameBased(5, 'sha1'),
    NAMESPACE_DNS: new PyUUID('6ba7b8109dad11d180b400c04fd430c8'),
    NAMESPACE_URL: new PyUUID('6ba7b8119dad11d180b400c04fd430c8'),
    NAMESPACE_OID: new PyUUID('6ba7b8129dad11d180b400c04fd430c8'),
    NAMESPACE_X500: new PyUUID('6ba7b8149dad11d180b400c04fd430c8'),
  };
}

// ---------------------------------------------------------------------------
// decimal (approximated with JS numbers)
// ---------------------------------------------------------------------------

export function createDecimalModule(): Record<string, unknown> {
  return {
    __name__: 'decimal',
    Decimal: named((v: unknown = 0) => (typeof v === 'string' ? parseFloat(v) : Number(v)), 'Decimal'),
    ROUND_HALF_UP: 'ROUND_HALF_UP',
    ROUND_HALF_EVEN: 'ROUND_HALF_EVEN',
  };
}

// ---------------------------------------------------------------------------
// dateutil
// ---------------------------------------------------------------------------

/** Western (Gregorian) Easter, dateutil's EASTER_WESTERN method (3). */
function easter(year: number, method = 3): PyDate {
  const y = year;
  const g = y % 19;
  let e = 0;
  let i: number;
  let j: number;
  let p: number;
  if (method < 3) {
    i = (19 * g + 15) % 30;
    j = (y + Math.floor(y / 4) + i) % 7;
    if (method === 2) {
      e = 10;
      if (y > 1600) e = e + Math.floor(y / 100) - 16 - Math.floor((Math.floor(y / 100) - 16) / 4);
    }
  } else {
    const c = Math.floor(y / 100);
    const h = (c - Math.floor(c / 4) - Math.floor((8 * c + 13) / 25) + 19 * g + 15) % 30;
    i = h - Math.floor(h / 28) * (1 - Math.floor(h / 28) * Math.floor(29 / (h + 1)) * Math.floor((21 - g) / 11));
    j = (y + Math.floor(y / 4) + i + 2 - c + Math.floor(c / 4)) % 7;
  }
  p = i - j + e;
  const d = 1 + ((p + 27 + Math.floor((p + 6) / 40)) % 31);
  const m = 3 + Math.floor((p + 26) / 30);
  return new PyDate(y, m, d);
}

class RelativeDelta {
  readonly __class_name__ = 'relativedelta';
  constructor(readonly p: Record<string, number | null>) {}

  private applyTo(d: PyDate, sign: number): PyDate {
    const p = this.p;
    let year = (p.year ?? d.year) + sign * (p.years ?? 0);
    let month = (p.month ?? d.month) + sign * (p.months ?? 0);
    year += Math.floor((month - 1) / 12);
    month = ((month - 1) % 12 + 12) % 12 + 1;
    const day = Math.min(p.day ?? d.day, daysInMonth(year, month));
    const isDt = d instanceof PyDateTime;
    let base: PyDate = isDt
      ? new PyDateTime(year, month, day, p.hour ?? d.hour, p.minute ?? d.minute, p.second ?? d.second, p.microsecond ?? d.microsecond, d.tzinfo)
      : new PyDate(year, month, day);
    const td = PyTimedelta.create([], {
      days: sign * ((p.days ?? 0) + (p.weeks ?? 0) * 7),
      hours: sign * (p.hours ?? 0),
      minutes: sign * (p.minutes ?? 0),
      seconds: sign * (p.seconds ?? 0),
      microseconds: sign * (p.microseconds ?? 0),
    });
    if (!isDt && (td.seconds || td.microseconds)) base = new PyDateTime(base.year, base.month, base.day);
    return base.__add__(td) as PyDate;
  }
  __radd__(o: unknown) {
    if (o instanceof PyDate) return this.applyTo(o, 1);
    return NOT_IMPLEMENTED;
  }
  __add__(o: unknown) {
    return this.__radd__(o);
  }
  __rsub__(o: unknown) {
    if (o instanceof PyDate) return this.applyTo(o, -1);
    return NOT_IMPLEMENTED;
  }
  __neg__() {
    const q: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(this.p)) q[k] = k.endsWith('s') && v !== null ? -v : v;
    return new RelativeDelta(q);
  }
  __repr__() {
    return `relativedelta(${Object.entries(this.p).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ')})`;
  }
}

function parseDate(s: string): PyDateTime {
  const str = s.trim();
  try {
    const v = fromIsoFormat(str.replace(' ', 'T'), 'datetime');
    return v as PyDateTime;
  } catch {
    /* fall through */
  }
  const formats = ['%m/%d/%Y', '%m/%d/%Y %H:%M:%S', '%m/%d/%Y %H:%M', '%d %B %Y', '%d %b %Y', '%B %d, %Y', '%b %d, %Y', '%B %d %Y', '%b %d %Y', '%Y/%m/%d', '%Y/%m/%d %H:%M:%S', '%d.%m.%Y', '%Y%m%d', '%a, %d %b %Y %H:%M:%S %z', '%a %b %d %H:%M:%S %Y'];
  for (const f of formats) {
    try {
      return strptime(str, f);
    } catch {
      /* try next */
    }
  }
  const t = Date.parse(str);
  if (!Number.isNaN(t)) return PyDateTime.fromEpochMicros(t * 1000);
  throw valueError(`Unknown string format: ${str}`);
}

export function createDateutilModule(): Record<string, unknown> {
  const relativedelta = named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const p = bindParams(
      'relativedelta',
      [['dt1', null], ['dt2', null], ['years', 0], ['months', 0], ['days', 0], ['leapdays', 0], ['weeks', 0], ['hours', 0], ['minutes', 0], ['seconds', 0], ['microseconds', 0], ['year', null], ['month', null], ['day', null], ['weekday', null], ['yearday', null], ['nlyearday', null], ['hour', null], ['minute', null], ['second', null], ['microsecond', null]],
      args,
      kw,
    );
    if (p.dt1 instanceof PyDate && p.dt2 instanceof PyDate) {
      const a = p.dt1 as PyDate;
      const b = p.dt2 as PyDate;
      let months = (a.year - b.year) * 12 + (a.month - b.month);
      const shifted = new RelativeDelta({ months }).__radd__(b) as PyDate;
      if (a instanceof PyDateTime ? compare(shifted, a) > 0 : shifted.ordinal() > a.ordinal()) months += months > 0 ? -1 : 0;
      const rest = (a as any).__sub__(new RelativeDelta({ months }).__radd__(b)) as PyTimedelta;
      return new RelativeDelta({ years: Math.trunc(months / 12), months: months % 12, days: rest.days, seconds: rest.seconds, microseconds: rest.microseconds });
    }
    const out: Record<string, number | null> = {};
    for (const k of ['years', 'months', 'days', 'weeks', 'hours', 'minutes', 'seconds', 'microseconds', 'year', 'month', 'day', 'hour', 'minute', 'second', 'microsecond']) out[k] = p[k] as number | null;
    return new RelativeDelta(out);
  }, 'relativedelta');
  const compare = (x: PyDate, y: PyDate) => ((x as any).__cmp__(y) as number);
  const easterMod = { __name__: 'dateutil.easter', easter: named((year: number, method = 3) => easter(year, method), 'easter'), EASTER_JULIAN: 1, EASTER_ORTHODOX: 2, EASTER_WESTERN: 3 };
  const relMod = { __name__: 'dateutil.relativedelta', relativedelta };
  const parserMod = { __name__: 'dateutil.parser', parse: named((s: string) => parseDate(s), 'parse'), isoparse: named((s: string) => fromIsoFormat(s, 'datetime'), 'isoparse') };
  const tzMod = {
    __name__: 'dateutil.tz',
    tzutc: named(() => UTC, 'tzutc'),
    UTC,
    tzoffset: named((name: string | null, seconds: number) => new PyTimezone(PyTimedelta.create([], { seconds }), name), 'tzoffset'),
  };
  return { __name__: 'dateutil', easter: easterMod, relativedelta: relMod, parser: parserMod, tz: tzMod };
}

export { PySet, iterate, pyRound, typeError };

// ---------------------------------------------------------------------------
// calendar / collections / itertools / functools (subsets)
// ---------------------------------------------------------------------------

export function createCalendarModule(): Record<string, unknown> {
  const weekday = (y: number, m: number, d: number) => new PyDate(y, m, d).weekday();
  return {
    __name__: 'calendar',
    isleap: pyfn('isleap', ['year'], (a) => isLeap(a.year)),
    leapdays: pyfn('leapdays', ['y1', 'y2'], (a) => {
      const f = (y: number) => Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400);
      return f(a.y2 - 1) - f(a.y1 - 1);
    }),
    monthrange: pyfn('monthrange', ['year', 'month'], (a) => {
      if (a.month < 1 || a.month > 12) throw new PyException('IllegalMonthError', `bad month number ${a.month}; must be 1-12`);
      return makeTuple([weekday(a.year, a.month, 1), daysInMonth(a.year, a.month)]);
    }),
    weekday: pyfn('weekday', ['year', 'month', 'day'], (a) => weekday(a.year, a.month, a.day)),
    monthcalendar: pyfn('monthcalendar', ['year', 'month'], (a) => {
      const first = weekday(a.year, a.month, 1);
      const n = daysInMonth(a.year, a.month);
      const weeks: number[][] = [];
      let week: number[] = new Array(first).fill(0);
      for (let d = 1; d <= n; d++) {
        week.push(d);
        if (week.length === 7) {
          weeks.push(week);
          week = [];
        }
      }
      if (week.length) weeks.push([...week, ...new Array(7 - week.length).fill(0)]);
      return weeks;
    }),
    month_name: [...MONTH_NAMES],
    month_abbr: [...MONTH_ABBR],
    day_name: [...DAY_NAMES],
    day_abbr: [...DAY_ABBR],
    MONDAY: 0, TUESDAY: 1, WEDNESDAY: 2, THURSDAY: 3, FRIDAY: 4, SATURDAY: 5, SUNDAY: 6,
  };
}

export function createCollectionsModule(): Record<string, unknown> {
  const defaultdict = pyfn('defaultdict', [['default_factory', null]], (a) => {
    const d = new PyDict() as PyDict & { __missing__?: (k: unknown) => unknown };
    const factory = a.default_factory;
    const origGet = d.get.bind(d);
    d.get = (k: unknown) => {
      if (d.has(k)) return origGet(k);
      if (factory === null) return origGet(k);
      const v = callValue(factory, []);
      d.set(k, v);
      return v;
    };
    return d;
  });
  const Counter = pyfn('Counter', [['iterable', null]], (a) => {
    const d = new PyDict();
    if (a.iterable !== null) for (const x of iterate(a.iterable)) d.set(x, (d.getOr(x, 0) as number) + 1);
    (d as any).most_common = pyfn('most_common', [['n', null]], (b) => {
      const items = d.entries().sort((x, y) => (y[1] as number) - (x[1] as number));
      return (b.n === null ? items : items.slice(0, b.n)).map((e) => makeTuple(e));
    });
    return d;
  });
  const OrderedDict = pyfn('OrderedDict', [['items', null]], (a) => {
    const d = new PyDict();
    if (a.items instanceof PyDict) for (const [k, v] of a.items.entries()) d.set(k, v);
    else if (a.items !== null) for (const kv of iterate(a.items)) d.set((kv as unknown[])[0], (kv as unknown[])[1]);
    return d;
  });
  const namedtuple = pyfn('namedtuple', ['typename', 'field_names'], (a) => {
    const fields: string[] = typeof a.field_names === 'string' ? a.field_names.replace(/,/g, ' ').split(/\s+/).filter(Boolean) : (toList(a.field_names) as string[]);
    return pyfn(a.typename, fields, (vals) => {
      const t = makeTuple(fields.map((f) => vals[f])) as any;
      return new Proxy(t, { get: (o, p) => (typeof p === 'string' && fields.includes(p) ? vals[p] : o[p]) });
    });
  });
  return { __name__: 'collections', defaultdict, Counter, OrderedDict, namedtuple };
}

export function createItertoolsModule(): Record<string, unknown> {
  return {
    __name__: 'itertools',
    chain: (...its: unknown[]) => its.flatMap((i) => toList(i)),
    product: (...raw: unknown[]) => {
      const lists = raw.filter((x) => !(x && typeof x === 'object' && (x as any)[Symbol.for('tablefaker.kwargs')])).map((i) => toList(i));
      let out: unknown[][] = [[]];
      for (const l of lists) out = out.flatMap((prefix) => l.map((x) => [...prefix, x]));
      return out.map((x) => makeTuple(x));
    },
    combinations: pyfn('combinations', ['iterable', 'r'], (a) => {
      const pool = toList(a.iterable);
      const out: unknown[] = [];
      const rec = (start: number, acc: unknown[]) => {
        if (acc.length === a.r) return void out.push(makeTuple([...acc]));
        for (let i = start; i < pool.length; i++) rec(i + 1, [...acc, pool[i]]);
      };
      rec(0, []);
      return out;
    }),
    permutations: pyfn('permutations', ['iterable', ['r', null]], (a) => {
      const pool = toList(a.iterable);
      const r = a.r ?? pool.length;
      const out: unknown[] = [];
      const rec = (acc: number[]) => {
        if (acc.length === r) return void out.push(makeTuple(acc.map((i) => pool[i])));
        for (let i = 0; i < pool.length; i++) if (!acc.includes(i)) rec([...acc, i]);
      };
      rec([]);
      return out;
    }),
    accumulate: pyfn('accumulate', ['iterable', ['func', null]], (a) => {
      const out: unknown[] = [];
      let acc: unknown;
      toList(a.iterable).forEach((x, i) => {
        acc = i === 0 ? x : a.func ? callValue(a.func, [acc, x]) : (acc as number) + (x as number);
        out.push(acc);
      });
      return out;
    }),
    islice: (it: unknown, ...args: number[]) => {
      const l = toList(it);
      return args.length === 1 ? l.slice(0, args[0] ?? undefined) : l.slice(args[0] ?? 0, args[1] ?? undefined).filter((_x, i) => i % (args[2] ?? 1) === 0);
    },
    repeat: pyfn('repeat', ['object', ['times', 1]], (a) => new Array(a.times).fill(a.object)),
    count: pyfn('count', [['start', 0], ['step', 1]], (a) => {
      let n = a.start - a.step;
      return { [Symbol.iterator]: () => ({ next: () => ({ value: (n += a.step), done: false }) }) };
    }),
    cycle: pyfn('cycle', ['iterable'], (a) => {
      const l = toList(a.iterable);
      let i = -1;
      return { [Symbol.iterator]: () => ({ next: () => ({ value: l[(i = (i + 1) % l.length)], done: l.length === 0 }) }) };
    }),
  };
}

export function createFunctoolsModule(): Record<string, unknown> {
  return {
    __name__: 'functools',
    reduce: pyfn('reduce', ['function', 'iterable', ['initial', NO_INITIAL]], (a) => {
      const l = toList(a.iterable);
      let acc = a.initial;
      let start = 0;
      if (acc === NO_INITIAL) {
        if (!l.length) throw typeError('reduce() of empty iterable with no initial value');
        acc = l[0];
        start = 1;
      }
      for (let i = start; i < l.length; i++) acc = callValue(a.function, [acc, l[i]]);
      return acc;
    }),
    lru_cache: (...args: unknown[]) => (typeof args[0] === 'function' ? args[0] : (f: unknown) => f),
    cache: (f: unknown) => f,
    wraps: () => (f: unknown) => f,
    partial: (fn: unknown, ...bound: unknown[]) => (...more: unknown[]) => callValue(fn, [...bound, ...more]),
  };
}
const NO_INITIAL = Symbol('no-initial');
