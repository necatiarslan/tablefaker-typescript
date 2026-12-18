/**
 * Python string formatting: format-spec mini-language (format(), f-strings,
 * str.format) and printf-style `%` formatting.
 */
import { PyDict, PyException, floatRepr, isTuple, numberStr, pyRepr, pyStr, typeError, valueError } from './values.js';

interface Spec {
  fill: string;
  align: string;
  sign: string;
  alt: boolean;
  zero: boolean;
  width: number;
  grouping: string;
  precision: number | null;
  type: string;
}

function parseSpec(spec: string): Spec {
  const m = /^(?:(.)?([<>=^]))?([+\- ])?(z)?(#)?(0)?(\d+)?([_,])?(?:\.(\d+))?([bcdeEfFgGnosxX%])?$/su.exec(spec);
  if (!m) throw valueError(`Invalid format specifier '${spec}'`);
  return {
    fill: m[1] ?? (m[6] && !m[2] ? '0' : ' '),
    align: m[2] ?? (m[6] ? '=' : ''),
    sign: m[3] ?? '-',
    alt: !!m[5],
    zero: !!m[6],
    width: m[7] ? parseInt(m[7], 10) : 0,
    grouping: m[8] ?? '',
    precision: m[9] !== undefined ? parseInt(m[9], 10) : null,
    type: m[10] ?? '',
  };
}

function group(intPart: string, sep: string, size = 3): string {
  if (!sep) return intPart;
  let out = '';
  let count = 0;
  for (let i = intPart.length - 1; i >= 0; i--) {
    out = intPart[i] + out;
    count++;
    if (count % size === 0 && i > 0) out = sep + out;
  }
  return out;
}

function pad(body: string, sign: string, s: Spec, defaultAlign: string): string {
  const align = s.align || defaultAlign;
  const total = [...sign].length + [...body].length;
  if (s.width <= total) return sign + body;
  const n = s.width - total;
  const fill = s.fill;
  switch (align) {
    case '<':
      return sign + body + fill.repeat(n);
    case '>':
      return fill.repeat(n) + sign + body;
    case '^': {
      const left = Math.floor(n / 2);
      return fill.repeat(left) + sign + body + fill.repeat(n - left);
    }
    case '=':
      return sign + fill.repeat(n) + body;
  }
  return sign + body;
}

/** Fixed notation with exact rounding (half-even on exact binary value is what Python does). */
function toFixed(x: number, prec: number): string {
  if (Math.abs(x) < 1e21) return x.toFixed(prec);
  // large numbers: build from BigInt
  const s = BigInt(Math.round(x)).toString();
  return prec > 0 ? s + '.' + '0'.repeat(prec) : s;
}

function toExp(x: number, prec: number, upper: boolean): string {
  const s = x.toExponential(prec); // "1.23e+5"
  const m = /^(-?[\d.]+)e([+-])(\d+)$/.exec(s)!;
  const out = `${m[1]}e${m[2]}${m[3].padStart(2, '0')}`;
  return upper ? out.toUpperCase() : out;
}

function formatGeneral(x: number, prec: number, alt: boolean, upper: boolean): string {
  if (prec === 0) prec = 1;
  if (x === 0) return alt ? '0.' + '0'.repeat(prec - 1) : '0';
  const exp = Math.floor(Math.log10(Math.abs(parseFloat(x.toExponential(prec - 1)))));
  let s: string;
  if (exp >= -4 && exp < prec) {
    s = toFixed(x, prec - 1 - exp);
    if (!alt && s.includes('.')) s = s.replace(/\.?0+$/, '');
  } else {
    s = toExp(x, prec - 1, upper);
    if (!alt) s = s.replace(/\.?0+e/, 'e').replace(/\.?0+E/, 'E');
  }
  return s;
}

function formatNumber(v: number, s: Spec): string {
  let type = s.type;
  const isIntVal = Number.isInteger(v);
  if (type === 'c') return pad(String.fromCodePoint(v), '', s, '<');
  const neg = v < 0 || Object.is(v, -0);
  let a = Math.abs(v);
  let body: string;
  if (type === '' && isIntVal && s.precision === null) type = 'd';
  switch (type) {
    case 'd':
    case 'n':
      if (!Number.isInteger(a)) throw valueError(`Unknown format code 'd' for object of type 'float'`);
      body = group(BigInt(a).toString(), s.grouping || (type === 'n' ? '' : ''));
      break;
    case 'x':
    case 'X':
    case 'o':
    case 'b': {
      const base = type === 'o' ? 8 : type === 'b' ? 2 : 16;
      body = BigInt(Math.trunc(a)).toString(base);
      if (type === 'X') body = body.toUpperCase();
      body = group(body, s.grouping === '_' ? '_' : '', 4);
      if (s.alt) body = '0' + (type === 'o' ? 'o' : type === 'b' ? 'b' : type) + body;
      break;
    }
    case 'f':
    case 'F': {
      body = toFixed(a, s.precision ?? 6);
      if (s.alt && !body.includes('.')) body += '.';
      if (s.grouping) {
        const [i, f] = body.split('.');
        body = group(i, s.grouping) + (f !== undefined ? '.' + f : '');
      }
      if (type === 'F') body = body.toUpperCase();
      break;
    }
    case 'e':
    case 'E':
      body = toExp(a, s.precision ?? 6, type === 'E');
      break;
    case 'g':
    case 'G':
      body = formatGeneral(a, s.precision ?? 6, s.alt, type === 'G');
      break;
    case '%': {
      a = a * 100;
      body = toFixed(a, s.precision ?? 6) + '%';
      break;
    }
    case '': {
      // float with no type: like 'g' but at least one digit past the point
      if (s.precision !== null) {
        body = formatGeneral(a, s.precision, s.alt, false);
        if (!/[.e]/.test(body) && !isIntVal) body += '';
      } else {
        body = isIntVal ? numberStr(a) : floatRepr(a);
      }
      if (s.grouping) {
        const [i, f] = body.split('.');
        body = group(i, s.grouping) + (f !== undefined ? '.' + f : '');
      }
      break;
    }
    case 's':
      throw valueError(`Unknown format code 's' for object of type '${isIntVal ? 'int' : 'float'}'`);
    default:
      throw valueError(`Unknown format code '${type}'`);
  }
  if (!Number.isFinite(v)) body = Number.isNaN(v) ? 'nan' : 'inf';
  const sign = neg ? '-' : s.sign === '+' ? '+' : s.sign === ' ' ? ' ' : '';
  return pad(body, sign, s, '>');
}

/** format(value, spec) */
export function formatValue(v: unknown, spec: string): string {
  if (v !== null && typeof v === 'object' && typeof (v as any).__format__ === 'function') {
    return (v as any).__format__(spec);
  }
  if (spec === '') return pyStr(v);
  const s = parseSpec(spec);
  if (typeof v === 'boolean') {
    if (s.type === '' || s.type === 's') return pad(v ? 'True' : 'False', '', s, '<');
    return formatNumber(v ? 1 : 0, s);
  }
  if (typeof v === 'bigint') return formatNumber(Number(v), s);
  if (typeof v === 'number') return formatNumber(v, s);
  if (s.type !== '' && s.type !== 's') {
    throw valueError(`Unknown format code '${s.type}' for object of type 'str'`);
  }
  let str = pyStr(v);
  if (s.precision !== null) str = [...str].slice(0, s.precision).join('');
  return pad(str, '', s, '<');
}

// ---------------------------------------------------------------------------
// printf-style formatting:  "%05.2f" % value
// ---------------------------------------------------------------------------

export function percentFormat(fmt: string, values: unknown): string {
  let args: unknown[];
  let mapping: PyDict | Record<string, unknown> | null = null;
  if (isTuple(values)) args = [...values];
  else if (values instanceof PyDict) {
    mapping = values;
    args = [values];
  } else args = [values];
  let idx = 0;
  const next = (): unknown => {
    if (idx >= args.length) throw typeError('not enough arguments for format string');
    return args[idx++];
  };
  const re = /%(?:\(([^)]*)\))?([#0\- +]*)(\*|\d+)?(?:\.(\*|\d+))?[hlL]?([diouxXeEfFgGcrsa%])/g;
  let usedMapping = false;
  const out = fmt.replace(re, (_m, key: string | undefined, flags: string, width: string | undefined, prec: string | undefined, conv: string) => {
    if (conv === '%') return '%';
    let value: unknown;
    if (key !== undefined) {
      if (!mapping) throw typeError('format requires a mapping');
      value = mapping instanceof PyDict ? mapping.get(key) : (mapping as any)[key];
      usedMapping = true;
    }
    let w = width === '*' ? Number(next()) : width ? parseInt(width, 10) : 0;
    const p = prec === '*' ? Number(next()) : prec !== undefined ? parseInt(prec, 10) : null;
    if (key === undefined) value = next();
    let left = flags.includes('-');
    if (w < 0) {
      left = true;
      w = -w;
    }
    const zero = flags.includes('0') && !left;
    const sign = flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '-';
    const alt = flags.includes('#');
    let spec = '';
    switch (conv) {
      case 's':
      case 'r':
      case 'a': {
        let s = conv === 's' ? pyStr(value) : pyRepr(value);
        if (p !== null) s = s.slice(0, p);
        return left ? s.padEnd(w) : s.padStart(w);
      }
      case 'c': {
        const s = typeof value === 'number' ? String.fromCodePoint(value) : String(value);
        return left ? s.padEnd(w) : s.padStart(w);
      }
      case 'i':
      case 'u':
        conv = 'd';
    }
    let n = typeof value === 'boolean' ? (value ? 1 : 0) : (value as number);
    if (typeof n !== 'number') {
      if (typeof value === 'string') throw typeError(`%${conv} format: a real number is required, not str`);
      n = Number(n);
    }
    if (conv === 'd') n = Math.trunc(n);
    spec = (left ? '<' : '') + (sign !== '-' ? sign : '') + (alt ? '#' : '') + (zero ? '0' : '') + (w ? String(w) : '');
    if (p !== null && conv !== 'd' && conv !== 'x' && conv !== 'X' && conv !== 'o') spec += '.' + p;
    let result = formatNumber(n, parseSpec(spec + conv));
    if (conv === 'd' && p !== null) {
      const neg = result.trim().startsWith('-');
      const digits = result.trim().replace('-', '').padStart(p, '0');
      result = (neg ? '-' : '') + digits;
      result = left ? result.padEnd(w) : result.padStart(w);
    }
    return result;
  });
  if (!mapping && idx < args.length) throw typeError('not all arguments converted during string formatting');
  void usedMapping;
  return out;
}

/** str.format(*args, **kwargs) */
export function strFormat(fmt: string, args: unknown[], kwargs: Record<string, unknown>, getattr: (o: unknown, n: string) => unknown, getitem: (o: unknown, k: unknown) => unknown): string {
  let auto = 0;
  let out = '';
  let i = 0;
  while (i < fmt.length) {
    const ch = fmt[i];
    if (ch === '{') {
      if (fmt[i + 1] === '{') {
        out += '{';
        i += 2;
        continue;
      }
      // find matching }
      let depth = 1;
      let j = i + 1;
      while (j < fmt.length && depth > 0) {
        if (fmt[j] === '{') depth++;
        else if (fmt[j] === '}') depth--;
        if (depth > 0) j++;
      }
      if (depth !== 0) throw valueError("Single '{' encountered in format string");
      const field = fmt.slice(i + 1, j);
      i = j + 1;
      // split field_name[!conv][:spec]
      let name = field;
      let conv = '';
      let spec = '';
      const colon = findTopLevel(field, ':');
      if (colon >= 0) {
        name = field.slice(0, colon);
        spec = field.slice(colon + 1);
      }
      const bang = name.indexOf('!');
      if (bang >= 0) {
        conv = name.slice(bang + 1);
        name = name.slice(0, bang);
      }
      // nested replacement fields in spec
      spec = spec.replace(/\{([^{}]*)\}/g, (_m, inner: string) => {
        const v = resolveField(inner === '' ? String(auto++) : inner, args, kwargs, getattr, getitem);
        return pyStr(v);
      });
      const m = /^([^.[]*)(.*)$/.exec(name)!;
      let first = m[1];
      if (first === '') first = String(auto++);
      let value = resolveField(first + m[2], args, kwargs, getattr, getitem);
      if (conv === 'r') value = pyRepr(value);
      else if (conv === 's') value = pyStr(value);
      else if (conv === 'a') value = pyRepr(value);
      out += formatValue(value, spec);
    } else if (ch === '}') {
      if (fmt[i + 1] === '}') {
        out += '}';
        i += 2;
        continue;
      }
      throw valueError("Single '}' encountered in format string");
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function findTopLevel(s: string, ch: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '[') depth++;
    else if (s[i] === ']') depth--;
    else if (s[i] === ch && depth === 0) return i;
  }
  return -1;
}

function resolveField(name: string, args: unknown[], kwargs: Record<string, unknown>, getattr: (o: unknown, n: string) => unknown, getitem: (o: unknown, k: unknown) => unknown): unknown {
  const m = /^([^.[]*)(.*)$/.exec(name)!;
  const head = m[1];
  let value: unknown;
  if (/^\d+$/.test(head)) {
    const n = parseInt(head, 10);
    if (n >= args.length) throw new PyException('IndexError', `Replacement index ${n} out of range for positional args tuple`);
    value = args[n];
  } else {
    if (!(head in kwargs)) throw new PyException('KeyError', `'${head}'`);
    value = kwargs[head];
  }
  const rest = m[2];
  const re = /\.(\w+)|\[([^\]]*)\]/g;
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(rest))) {
    if (mm[1] !== undefined) value = getattr(value, mm[1]);
    else value = getitem(value, /^\d+$/.test(mm[2]) ? parseInt(mm[2], 10) : mm[2]);
  }
  return value;
}
