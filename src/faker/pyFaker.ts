/**
 * A Python-Faker compatible API (`fake.first_name()`, `fake.date_between(start_date='-1y')`,
 * `fake.unique.email()`...) implemented on top of @faker-js/faker.
 *
 * Method names, parameters and return types follow Python Faker. Methods that
 * are not mapped explicitly fall back to a faker-js method with the camelCase
 * name (e.g. `fake.vehicle_model()` -> faker.vehicle.model()).
 */
import { Faker, allLocales, base, en, type LocaleDefinition } from '@faker-js/faker';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { PyDate, PyDateTime, PyTime, PyTimedelta, PyTimezone, strftime } from '../python/modules/datetime.js';
import { PyRandom } from '../python/modules/random.js';
import { PyUUID } from '../python/modules/misc.js';
import { callValue } from '../python/runtime.js';
import {
  PY_NAME,
  PyDict,
  PyException,
  PySet,
  bindParams,
  isKwargs,
  makeKwargs,
  makeTuple,
  splitKwargs,
  toList,
  truthy,
  typeError,
  valueError,
  type ParamSpec,
} from '../python/values.js';

type Impl = (f: PyFaker, p: Record<string, any>) => unknown;
interface MethodDef {
  params: ParamSpec;
  impl: Impl;
  varkw?: boolean;
}

const METHODS: Record<string, MethodDef> = {};

function def(name: string, params: ParamSpec, impl: Impl, varkw = false): void {
  METHODS[name] = { params, impl, varkw };
}

const US_PER_SEC = 1_000_000;
const US_PER_DAY = 86_400_000_000;

// ---------------------------------------------------------------------------
// locale mapping
// ---------------------------------------------------------------------------

const LOCALES = allLocales as unknown as Record<string, LocaleDefinition>;

export function resolveLocale(locale: unknown): { name: string; defs: LocaleDefinition[] } {
  const raw = Array.isArray(locale) ? locale[0] : locale;
  let name = typeof raw === 'string' && raw ? raw.replace('-', '_') : 'en_US';
  const lang = name.split('_')[0];
  const chain: LocaleDefinition[] = [];
  if (LOCALES[name]) chain.push(LOCALES[name]);
  else if (LOCALES[lang]) {
    chain.push(LOCALES[lang]);
  } else {
    name = 'en_US';
    chain.push(LOCALES.en_US);
  }
  if (LOCALES[lang] && chain[0] !== LOCALES[lang]) chain.push(LOCALES[lang]);
  if (!chain.includes(en)) chain.push(en);
  chain.push(base);
  return { name, defs: chain };
}

// ---------------------------------------------------------------------------
// Date argument parsing (Python Faker semantics)
// ---------------------------------------------------------------------------

const TD_UNITS: Record<string, number> = {
  y: 365.25 * US_PER_DAY,
  M: 30.42 * US_PER_DAY,
  w: 7 * US_PER_DAY,
  d: US_PER_DAY,
  h: 3600 * US_PER_SEC,
  m: 60 * US_PER_SEC,
  s: US_PER_SEC,
};

function parseOffset(text: string): number | null {
  const s = text.trim();
  if (!s) return null;
  const re = /([+-]?)(\d+)([yMwdhms])/g;
  let total = 0;
  let consumed = 0;
  let sign = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index !== consumed) return null;
    if (m[1]) sign = m[1] === '-' ? -1 : 1;
    total += sign * parseInt(m[2], 10) * TD_UNITS[m[3]];
    consumed = m.index + m[0].length;
  }
  return consumed === s.length ? total : null;
}

/** Epoch microseconds for a datetime-like Faker argument (local wall clock semantics). */
function toEpochMicros(v: unknown, nowUs: number): number {
  if (v === null || v === undefined) return nowUs;
  if (v instanceof PyDateTime) return Math.round(v.timestamp() * US_PER_SEC);
  if (v instanceof PyDate) return Math.round(new PyDateTime(v.year, v.month, v.day).timestamp() * US_PER_SEC);
  if (v instanceof PyTimedelta) return nowUs + v.totalMicros;
  if (typeof v === 'number') return nowUs + v * US_PER_SEC;
  if (typeof v === 'string') {
    if (v === 'now' || v === 'today') return nowUs;
    const off = parseOffset(v);
    if (off === null) throw new PyException('ParseError', `Can't parse date string \`${v}\``);
    return nowUs + off;
  }
  if (v instanceof Date) return v.getTime() * 1000;
  throw new PyException('ParseError', `Invalid format for date ${String(v)}`);
}

/** Ordinal day for a date-like Faker argument. */
function toOrdinal(v: unknown): number {
  const today = PyDate.today();
  if (v === null || v === undefined) return today.ordinal();
  if (v instanceof PyDate) return v.ordinal();
  if (v instanceof PyTimedelta) return today.ordinal() + v.days;
  if (typeof v === 'number') return today.ordinal() + Math.trunc(v);
  if (typeof v === 'string') {
    if (v === 'today' || v === 'now') return today.ordinal();
    const off = parseOffset(v);
    if (off === null) throw new PyException('ParseError', `Can't parse date string \`${v}\``);
    const now = PyDateTime.now();
    return (now.__add__(PyTimedelta.fromMicros(Math.round(off))) as PyDateTime).ordinal();
  }
  if (v instanceof Date) return PyDate.fromJsUTC(v).ordinal();
  throw new PyException('ParseError', `Invalid format for date ${String(v)}`);
}

function localDateTime(us: number, tz: unknown): PyDateTime {
  if (tz instanceof PyTimezone) return PyDateTime.fromEpochMicros(us, tz);
  return PyDateTime.fromTimestamp(us / US_PER_SEC);
}

// ---------------------------------------------------------------------------
// The Faker object
// ---------------------------------------------------------------------------

class UniqueProxy {
  private seen = new Map<string, PySet>();
  constructor(private readonly owner: PyFaker) {}
  clear = () => {
    this.seen.clear();
    return null;
  };
  __getattr__(name: string): unknown {
    const fn = this.owner.__getattr__(name);
    if (typeof fn !== 'function') return fn;
    const wrapped = (...args: unknown[]) => {
      const key = name + JSON.stringify(args.map((a) => (isKwargs(a) ? { ...a } : String(a))));
      let set = this.seen.get(key);
      if (!set) {
        set = new PySet();
        this.seen.set(key, set);
      }
      for (let i = 0; i < 1000; i++) {
        const v = (fn as (...a: unknown[]) => unknown)(...args);
        if (!set.has(v)) {
          set.add(v);
          return v;
        }
      }
      throw new PyException('UniquenessException', `Got duplicated values after 1,000 iterations.`);
    };
    (wrapped as any)[PY_NAME] = name;
    return wrapped;
  }
}

export class PyFaker {
  readonly __class_name__ = 'Generator';
  readonly faker: Faker;
  readonly localeName: string;
  readonly unique: UniqueProxy;
  /** `fake.random` — a Python Random instance seeded together with the faker. */
  readonly random: PyRandom;
  private readonly custom = new Map<string, Function>();
  private readonly cache = new Map<string, Function>();

  constructor(locale?: unknown) {
    const { name, defs } = resolveLocale(locale);
    this.localeName = name;
    this.faker = new Faker({ locale: defs });
    this.unique = new UniqueProxy(this);
    this.random = new PyRandom();
  }

  /** argument groups for `{{formatter:group}}` templates */
  readonly argumentGroups = new Map<string, Record<string, unknown>>();
  customNames(): string[] {
    return [...this.custom.keys()];
  }
  setCustom(name: string, fn: unknown): void {
    this.custom.set(name, (...a: unknown[]) => callValue(fn, a));
    this.cache.delete(name);
  }

  seed(seed: unknown): void {
    if (seed === null || seed === undefined) return;
    const n = typeof seed === 'number' ? Math.trunc(seed) : parseInt(createHash('md5').update(String(seed)).digest('hex').slice(0, 8), 16);
    this.faker.seed(n);
    this.random.seed(seed);
  }

  seed_instance = (seed: unknown = null) => {
    this.seed(seed);
    return null;
  };

  /**
   * Add a provider. Accepts an object of functions, a class (instantiated with
   * this faker as argument) or an instance. Every public method becomes
   * available as `fake.<method>()`.
   */
  add_provider = (provider: unknown) => {
    let obj = provider as any;
    if (typeof provider === 'function' && /^class[\s{]/.test(Function.prototype.toString.call(provider))) {
      obj = new (provider as any)(this);
    }
    if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) throw typeError('provider must be an object or class');
    const names = new Set<string>();
    for (let p = obj; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const n of Object.getOwnPropertyNames(p)) if (n !== 'constructor' && !n.startsWith('_')) names.add(n);
    }
    for (const n of names) {
      const v = obj[n];
      if (typeof v === 'function') this.custom.set(n, v.bind(obj));
    }
    this.cache.clear();
    return null;
  };

  /** Python attribute lookup used by the interpreter. */
  __getattr__(name: string): unknown {
    const cached = this.cache.get(name);
    if (cached) return cached;
    let fn: Function | undefined = this.custom.get(name);
    if (!fn) {
      const m = METHODS[name];
      if (m) {
        fn = (...raw: unknown[]) => {
          const [args, kw] = splitKwargs(raw);
          return m.impl(this, bindParams(name, m.params, args, kw, { varkw: m.varkw }));
        };
      }
    }
    if (!fn && name in this) return undefined; // own attributes (random, unique, seed_instance...)
    if (!fn) fn = this.fakerJsFallback(name);
    if (!fn) return undefined;
    (fn as any)[PY_NAME] = name;
    this.cache.set(name, fn);
    return fn;
  }

  private fakerJsFallback(name: string): Function | undefined {
    const camel = name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
    const f = this.faker as any;
    const modules = ['person', 'location', 'internet', 'company', 'commerce', 'finance', 'lorem', 'word', 'phone', 'color', 'system', 'string', 'number', 'datatype', 'date', 'vehicle', 'animal', 'book', 'music', 'food', 'airline', 'hacker', 'database', 'git', 'science', 'image'];
    // "<module>_<method>" e.g. vehicle_model, animal_dog
    const idx = name.indexOf('_');
    if (idx > 0) {
      const mod = name.slice(0, idx);
      const rest = name.slice(idx + 1).replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
      if (modules.includes(mod) && typeof f[mod]?.[rest] === 'function') return wrapJs(f[mod][rest].bind(f[mod]));
    }
    for (const mod of modules) {
      if (typeof f[mod]?.[camel] === 'function') return wrapJs(f[mod][camel].bind(f[mod]));
    }
    return undefined;
  }

  // ----- helpers for providers --------------------------------------------

  int(min: number, max: number): number {
    if (max < min) throw valueError(`empty range for randrange(${min}, ${max + 1})`);
    return this.faker.number.int({ min, max });
  }
  float01(): number {
    return this.faker.number.float({ min: 0, max: 1, fractionDigits: 15 });
  }
  pick<T>(items: readonly T[]): T {
    return this.faker.helpers.arrayElement(items as T[]);
  }
  /** Replace # with digits, ? with letters. */
  bothify(text: string, letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'): string {
    return this.lexify(this.numerify(text), letters);
  }
  numerify(text: string): string {
    return text.replace(/[#%$!@]/g, (c) => {
      switch (c) {
        case '#':
          return String(this.int(0, 9));
        case '%':
          return String(this.int(1, 9));
        case '$':
          return String(this.int(2, 9));
        case '!':
          return this.int(0, 1) ? String(this.int(0, 9)) : '';
        default:
          return this.int(0, 1) ? String(this.int(1, 9)) : '';
      }
    });
  }
  lexify(text: string, letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'): string {
    return text.replace(/\?/g, () => letters[this.int(0, letters.length - 1)]);
  }
  get isEnglish(): boolean {
    return this.localeName === 'en' || this.localeName.startsWith('en_');
  }
  /** A lorem word: English words for English locales (like Python Faker), latin otherwise. */
  loremWord(): string {
    return this.isEnglish ? this.faker.word.sample().toLowerCase() : this.faker.lorem.word();
  }
  get isEnUS(): boolean {
    return this.localeName === 'en_US' || this.localeName === 'en';
  }
  nowUs(): number {
    return Date.now() * 1000;
  }
}

function wrapJs(fn: (...a: any[]) => unknown): Function {
  return (...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const jsArgs = Object.keys(kw).length ? [...args, kw] : args;
    return fn(...jsArgs);
  };
}

// ---------------------------------------------------------------------------
// Provider data
// ---------------------------------------------------------------------------

const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};
const US_TERRITORIES = ['AS', 'GU', 'MP', 'PR', 'VI'];
const US_FREELY_ASSOCIATED = ['FM', 'MH', 'PW'];
const MILITARY_STATES = ['AA', 'AE', 'AP'];
const CITY_PREFIXES = ['North', 'East', 'West', 'South', 'New', 'Lake', 'Port'];
const CITY_SUFFIXES = ['town', 'ton', 'land', 'ville', 'berg', 'burgh', 'borough', 'bury', 'view', 'port', 'mouth', 'stad', 'furt', 'chester', 'fort', 'haven', 'side', 'shire'];
const STREET_SUFFIXES = ['Alley', 'Avenue', 'Boulevard', 'Bridge', 'Circle', 'Court', 'Creek', 'Crossing', 'Drive', 'Estates', 'Expressway', 'Fields', 'Freeway', 'Gardens', 'Heights', 'Highway', 'Hill', 'Island', 'Junction', 'Lake', 'Lane', 'Loop', 'Manor', 'Meadows', 'Mill', 'Mission', 'Mount', 'Mountain', 'Parkway', 'Pass', 'Path', 'Pike', 'Place', 'Plains', 'Point', 'Port', 'Ranch', 'Ridge', 'River', 'Road', 'Route', 'Row', 'Square', 'Station', 'Stream', 'Street', 'Summit', 'Terrace', 'Trail', 'Tunnel', 'Valley', 'View', 'Village', 'Ville', 'Way', 'Wells'];
const COMPANY_SUFFIXES = ['Inc', 'and Sons', 'LLC', 'Group', 'PLC', 'Ltd'];
const FREE_EMAIL_DOMAINS = ['gmail.com', 'yahoo.com', 'hotmail.com'];
const SAFE_DOMAINS = ['example.org', 'example.com', 'example.net'];
const TLDS = ['com', 'com', 'com', 'com', 'com', 'com', 'biz', 'info', 'net', 'org'];
const URI_PAGES = ['index', 'home', 'search', 'main', 'post', 'homepage', 'category', 'register', 'login', 'faq', 'about', 'terms', 'privacy', 'author'];
const URI_PATHS = ['app', 'main', 'wp-content', 'search', 'category', 'tag', 'categories', 'tags', 'blog', 'posts', 'list', 'explore'];
const URI_EXTENSIONS = ['.html', '.html', '.html', '.htm', '.htm', '.php', '.php', '.jsp', '.asp'];
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH'];
const HTTP_STATUS = [100, 101, 102, 103, 200, 201, 202, 203, 204, 205, 206, 207, 208, 226, 300, 301, 302, 303, 304, 305, 307, 308, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418, 421, 422, 423, 424, 425, 426, 428, 429, 431, 451, 500, 501, 502, 503, 504, 505, 506, 507, 508, 510, 511];
const FILE_EXTENSIONS: Record<string, string[]> = {
  audio: ['flac', 'mp3', 'wav'],
  image: ['bmp', 'gif', 'jpeg', 'jpg', 'png', 'tiff'],
  office: ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers', 'key', 'pdf'],
  text: ['css', 'csv', 'html', 'js', 'json', 'txt'],
  video: ['mp4', 'avi', 'mov', 'webm'],
};
const MIME_TYPES: Record<string, string[]> = {
  application: ['application/json', 'application/pdf', 'application/zip', 'application/xml', 'application/javascript', 'application/octet-stream'],
  audio: ['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm'],
  image: ['image/gif', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/webp'],
  message: ['message/http', 'message/rfc822'],
  model: ['model/vrml', 'model/x3d+xml'],
  multipart: ['multipart/form-data', 'multipart/mixed'],
  text: ['text/css', 'text/csv', 'text/html', 'text/plain', 'text/xml'],
  video: ['video/mp4', 'video/mpeg', 'video/ogg', 'video/webm'],
};
const COLOR_NAMES = ['AliceBlue', 'AntiqueWhite', 'Aqua', 'Aquamarine', 'Azure', 'Beige', 'Bisque', 'Black', 'BlanchedAlmond', 'Blue', 'BlueViolet', 'Brown', 'BurlyWood', 'CadetBlue', 'Chartreuse', 'Chocolate', 'Coral', 'CornflowerBlue', 'Cornsilk', 'Crimson', 'Cyan', 'DarkBlue', 'DarkCyan', 'DarkGoldenRod', 'DarkGray', 'DarkGreen', 'DarkKhaki', 'DarkMagenta', 'DarkOliveGreen', 'DarkOrange', 'DarkOrchid', 'DarkRed', 'DarkSalmon', 'DarkSeaGreen', 'DarkSlateBlue', 'DarkSlateGray', 'DarkTurquoise', 'DarkViolet', 'DeepPink', 'DeepSkyBlue', 'DimGray', 'DodgerBlue', 'FireBrick', 'FloralWhite', 'ForestGreen', 'Fuchsia', 'Gainsboro', 'GhostWhite', 'Gold', 'GoldenRod', 'Gray', 'Green', 'GreenYellow', 'HoneyDew', 'HotPink', 'IndianRed', 'Indigo', 'Ivory', 'Khaki', 'Lavender', 'LavenderBlush', 'LawnGreen', 'LemonChiffon', 'LightBlue', 'LightCoral', 'LightCyan', 'LightGray', 'LightGreen', 'LightPink', 'LightSalmon', 'LightSeaGreen', 'LightSkyBlue', 'LightSlateGray', 'LightSteelBlue', 'LightYellow', 'Lime', 'LimeGreen', 'Linen', 'Magenta', 'Maroon', 'MediumAquaMarine', 'MediumBlue', 'MediumOrchid', 'MediumPurple', 'MediumSeaGreen', 'MediumSlateBlue', 'MediumSpringGreen', 'MediumTurquoise', 'MediumVioletRed', 'MidnightBlue', 'MintCream', 'MistyRose', 'Moccasin', 'NavajoWhite', 'Navy', 'OldLace', 'Olive', 'OliveDrab', 'Orange', 'OrangeRed', 'Orchid', 'PaleGoldenRod', 'PaleGreen', 'PaleTurquoise', 'PaleVioletRed', 'PapayaWhip', 'PeachPuff', 'Peru', 'Pink', 'Plum', 'PowderBlue', 'Purple', 'Red', 'RosyBrown', 'RoyalBlue', 'SaddleBrown', 'Salmon', 'SandyBrown', 'SeaGreen', 'SeaShell', 'Sienna', 'Silver', 'SkyBlue', 'SlateBlue', 'SlateGray', 'Snow', 'SpringGreen', 'SteelBlue', 'Tan', 'Teal', 'Thistle', 'Tomato', 'Turquoise', 'Violet', 'Wheat', 'White', 'WhiteSmoke', 'Yellow', 'YellowGreen'];
const SAFE_COLOR_NAMES = ['black', 'maroon', 'green', 'navy', 'olive', 'purple', 'teal', 'lime', 'blue', 'silver', 'gray', 'yellow', 'fuchsia', 'aqua', 'white'];
const CRYPTOCURRENCIES: Array<[string, string]> = [['AMP', 'AMP'], ['AUR', 'Auroracoin'], ['BC', 'BlackCoin'], ['BTC', 'Bitcoin'], ['BURST', 'Burstcoin'], ['DASH', 'Dash'], ['DOGE', 'Dogecoin'], ['EMC', 'Emercoin'], ['ETH', 'Ethereum'], ['ETC', 'Ethereum Classic'], ['GRC', 'Gridcoin'], ['KOI', 'Coinye'], ['LTC', 'Litecoin'], ['MSC', 'Omni'], ['MZC', 'MazaCoin'], ['NMC', 'Namecoin'], ['NXT', 'Nxt'], ['POT', 'PotCoin'], ['PPC', 'Peercoin'], ['TIT', 'Titcoin'], ['VTC', 'Vertcoin'], ['XDN', 'DigitalNote'], ['XMR', 'Monero'], ['XPM', 'Primecoin'], ['XRP', 'Ripple'], ['ZEC', 'Zcash'], ['STC', 'SwiftCoin'], ['BCN', 'Bytecoin'], ['FTH', 'Feathercoin'], ['NEO', 'NEO'], ['NEM', 'XEM'], ['USDT', 'Tether'], ['IOTA', 'IOTA'], ['DRC', 'Decred'], ['WAVES', 'Waves Platform'], ['LSK', 'Lisk'], ['ZCL', 'Zclassic'], ['BCH', 'Bitcoin Cash'], ['UBQ', 'Ubiq'], ['EOS', 'EOS.IO'], ['SRN', 'Sirin Labs'], ['TRX', 'TRON'], ['ADA', 'Cardano']];
const LANGUAGE_CODES = ['aa', 'af', 'ak', 'am', 'an', 'ar', 'as', 'ast', 'az', 'be', 'bg', 'bn', 'bo', 'br', 'bs', 'ca', 'cs', 'cy', 'da', 'de', 'dv', 'dz', 'el', 'en', 'eo', 'es', 'et', 'eu', 'fa', 'fi', 'fil', 'fo', 'fr', 'fy', 'ga', 'gd', 'gl', 'gu', 'ha', 'he', 'hi', 'hr', 'ht', 'hu', 'hy', 'ia', 'id', 'ig', 'is', 'it', 'iu', 'ja', 'ka', 'kk', 'kl', 'km', 'kn', 'ko', 'ks', 'ku', 'kw', 'ky', 'lb', 'lg', 'li', 'ln', 'lo', 'lt', 'lv', 'mg', 'mi', 'mk', 'ml', 'mn', 'mr', 'ms', 'mt', 'my', 'nb', 'ne', 'nl', 'nn', 'nr', 'oc', 'om', 'or', 'os', 'pa', 'pl', 'ps', 'pt', 'ro', 'ru', 'rw', 'sa', 'sc', 'sd', 'se', 'si', 'sk', 'sl', 'so', 'sq', 'sr', 'ss', 'st', 'sv', 'sw', 'ta', 'te', 'tg', 'th', 'ti', 'tk', 'tl', 'tn', 'tr', 'ts', 'tt', 'ug', 'uk', 'ur', 'uz', 've', 'vi', 'wa', 'wo', 'xh', 'yi', 'yo', 'zh', 'zu'];
const LOCALES_LIST = ['en_US', 'en_GB', 'de_DE', 'fr_FR', 'es_ES', 'it_IT', 'ja_JP', 'zh_CN', 'pt_BR', 'ru_RU', 'nl_NL', 'sv_SE', 'tr_TR', 'pl_PL', 'ko_KR', 'da_DK', 'fi_FI', 'nb_NO', 'cs_CZ', 'hu_HU'];
const TIMEZONES = ['Africa/Cairo', 'Africa/Johannesburg', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/New_York', 'America/Sao_Paulo', 'America/Toronto', 'Asia/Dubai', 'Asia/Hong_Kong', 'Asia/Kolkata', 'Asia/Shanghai', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney', 'Europe/Berlin', 'Europe/Istanbul', 'Europe/London', 'Europe/Madrid', 'Europe/Moscow', 'Europe/Paris', 'Europe/Rome', 'Pacific/Auckland', 'Pacific/Honolulu'];
const PROCESSORS = ['i686', 'x86_64'];
const MAC_PROCESSORS = ['Intel', 'PPC', 'U; Intel', 'U; PPC'];
const LINUX_PROCESSORS = ['i686', 'x86_64'];
const WINDOWS_TOKENS = ['Windows 95', 'Windows 98', 'Windows 98; Win 9x 4.90', 'Windows CE', 'Windows NT 4.0', 'Windows NT 5.0', 'Windows NT 5.01', 'Windows NT 5.1', 'Windows NT 5.2', 'Windows NT 6.0', 'Windows NT 6.1', 'Windows NT 6.2', 'Windows NT 10.0'];
const SCHOOL_TYPES = ['public', 'private', 'charter'];

const SENTENCE_END = '.';

// ---------------------------------------------------------------------------
// Methods: person
// ---------------------------------------------------------------------------

def('name', [], (f) => f.faker.person.fullName());
def('name_male', [], (f) => f.faker.person.fullName({ sex: 'male' }));
def('name_female', [], (f) => f.faker.person.fullName({ sex: 'female' }));
def('name_nonbinary', [], (f) => f.faker.person.fullName());
def('first_name', [], (f) => f.faker.person.firstName());
def('first_name_male', [], (f) => f.faker.person.firstName('male'));
def('first_name_female', [], (f) => f.faker.person.firstName('female'));
def('first_name_nonbinary', [], (f) => f.faker.person.firstName());
def('last_name', [], (f) => f.faker.person.lastName());
def('last_name_male', [], (f) => f.faker.person.lastName('male'));
def('last_name_female', [], (f) => f.faker.person.lastName('female'));
def('last_name_nonbinary', [], (f) => f.faker.person.lastName());
def('middle_name', [], (f) => f.faker.person.middleName());
def('prefix', [], (f) => f.faker.person.prefix());
def('prefix_male', [], (f) => f.faker.person.prefix('male'));
def('prefix_female', [], (f) => f.faker.person.prefix('female'));
def('prefix_nonbinary', [], (f) => f.faker.person.prefix());
def('suffix', [], (f) => f.faker.person.suffix());
def('suffix_male', [], (f) => f.faker.person.suffix());
def('suffix_female', [], (f) => f.faker.person.suffix());
def('suffix_nonbinary', [], (f) => f.faker.person.suffix());
def('language_name', [], (f) => f.faker.location.language().name);
def('job', [], (f) => f.faker.person.jobTitle());
def('job_male', [], (f) => f.faker.person.jobTitle());
def('job_female', [], (f) => f.faker.person.jobTitle());

// ---------------------------------------------------------------------------
// address
// ---------------------------------------------------------------------------

const stateAbbrs = (incT = true, incF = true) => [...Object.keys(US_STATES), ...(incT ? US_TERRITORIES : []), ...(incF ? US_FREELY_ASSOCIATED : [])];

def('address', [], (f) => {
  if (f.isEnUS) return `${f.faker.location.streetAddress(f.int(0, 4) === 0)}\n${f.faker.location.city()}, ${f.pick(Object.keys(US_STATES))} ${f.faker.location.zipCode('#####')}`;
  return `${f.faker.location.streetAddress()}\n${f.faker.location.zipCode()} ${f.faker.location.city()}`;
});
def('street_address', [], (f) => f.faker.location.streetAddress(f.isEnUS ? f.int(0, 4) === 0 : false));
def('street_name', [], (f) => f.faker.location.street());
def('street_suffix', [], (f) => (f.isEnUS ? f.pick(STREET_SUFFIXES) : f.faker.location.street().split(' ').pop()!));
def('building_number', [], (f) => f.faker.location.buildingNumber());
def('secondary_address', [], (f) => f.faker.location.secondaryAddress());
def('city', [], (f) => f.faker.location.city());
def('city_prefix', [], (f) => f.pick(CITY_PREFIXES));
def('city_suffix', [], (f) => f.pick(CITY_SUFFIXES));
def('state', [], (f) => f.faker.location.state());
def('administrative_unit', [], (f) => f.faker.location.state());
def('state_abbr', [['include_territories', true], ['include_freely_associated_states', true]], (f, p) =>
  f.isEnUS ? f.pick(stateAbbrs(truthy(p.include_territories), truthy(p.include_freely_associated_states))) : f.faker.location.state({ abbreviated: true }),
);
def('postcode', [], (f) => (f.isEnUS ? f.faker.location.zipCode('#####') : f.faker.location.zipCode()));
def('zipcode', [], (f) => (f.isEnUS ? f.faker.location.zipCode('#####') : f.faker.location.zipCode()));
def('postalcode', [], (f) => (f.isEnUS ? f.faker.location.zipCode('#####') : f.faker.location.zipCode()));
def('zipcode_plus4', [], (f) => f.faker.location.zipCode('#####-####'));
def('postalcode_plus4', [], (f) => f.faker.location.zipCode('#####-####'));
def('postcode_in_state', [['state_abbr', null]], (f, p) => f.faker.location.zipCode({ state: p.state_abbr ?? f.pick(Object.keys(US_STATES)) }));
def('zipcode_in_state', [['state_abbr', null]], (f, p) => f.faker.location.zipCode({ state: p.state_abbr ?? f.pick(Object.keys(US_STATES)) }));
def('postalcode_in_state', [['state_abbr', null]], (f, p) => f.faker.location.zipCode({ state: p.state_abbr ?? f.pick(Object.keys(US_STATES)) }));
def('country', [], (f) => f.faker.location.country());
def('country_code', [['representation', 'alpha-2']], (f, p) => f.faker.location.countryCode(p.representation === 'alpha-3' ? 'alpha-3' : 'alpha-2'));
def('current_country_code', [], (f) => (f.localeName.includes('_') ? f.localeName.split('_')[1] : 'US'));
def('current_country', [], (f) => (f.isEnUS ? 'United States' : f.faker.location.country()));
def('county', [], (f) => f.faker.location.county());
def('latitude', [], (f) => f.faker.location.latitude({ precision: 6 }));
def('longitude', [], (f) => f.faker.location.longitude({ precision: 6 }));
def('latlng', [], (f) => makeTuple([f.faker.location.latitude({ precision: 6 }), f.faker.location.longitude({ precision: 6 })]));
def('coordinate', [['center', null], ['radius', 0.001]], (f, p) =>
  p.center === null ? f.faker.number.float({ min: -180, max: 180, fractionDigits: 6 }) : Number((p.center + (f.float01() * 2 - 1) * p.radius).toFixed(6)),
);
def('local_latlng', [['country_code', 'US'], ['coords_only', false]], (f, p) => {
  const lat = String(f.faker.location.latitude({ min: 25, max: 49, precision: 5 }));
  const lng = String(f.faker.location.longitude({ min: -124, max: -67, precision: 5 }));
  return truthy(p.coords_only) ? makeTuple([lat, lng]) : makeTuple([lat, lng, f.faker.location.city(), p.country_code, f.pick(TIMEZONES.filter((t) => t.startsWith('America')))]);
});
def('location_on_land', [['coords_only', false]], (f, p) => {
  const lat = String(f.faker.location.latitude({ precision: 5 }));
  const lng = String(f.faker.location.longitude({ precision: 5 }));
  return truthy(p.coords_only) ? makeTuple([lat, lng]) : makeTuple([lat, lng, f.faker.location.city(), f.faker.location.countryCode(), f.pick(TIMEZONES)]);
});
def('military_state', [], (f) => f.pick(MILITARY_STATES));
def('military_ship', [], (f) => f.pick(['USS', 'USNS', 'USNV', 'USCGC']));
def('military_apo', [], (f) => f.numerify('PSC ####, Box ####'));
def('military_dpo', [], (f) => f.numerify('Unit #### Box ####'));

// ---------------------------------------------------------------------------
// phone
// ---------------------------------------------------------------------------

const US_PHONE_FORMATS = ['$##$######', '$##$######', '$##-$##-####', '$##-$##-####', '($##)$##-####', '($##)$##-####', '$##.$##.####', '$##.$##.####', '$##-$##-####x###', '$##-$##-####x####', '$##-$##-####x#####', '($##)$##-####x###', '($##)$##-####x####', '($##)$##-####x#####', '$##.$##.####x###', '$##.$##.####x####', '$##.$##.####x#####', '+1-$##-$##-####', '001-$##-$##-####', '+1-$##-$##-####x###', '+1-$##-$##-####x####', '+1-$##-$##-####x#####', '001-$##-$##-####x###', '001-$##-$##-####x####', '001-$##-$##-####x#####'];
const US_BASIC_PHONE_FORMATS = ['$##$######', '$##-$##-####', '($##)$##-####'];
def('phone_number', [], (f) => (f.isEnUS ? f.numerify(f.pick(US_PHONE_FORMATS)) : f.faker.phone.number()));
def('basic_phone_number', [], (f) => (f.isEnUS ? f.numerify(f.pick(US_BASIC_PHONE_FORMATS)) : f.faker.phone.number()));
def('msisdn', [], (f) => f.numerify('#############'));
def('country_calling_code', [], (f) => '+' + f.int(1, 998));

// ---------------------------------------------------------------------------
// internet
// ---------------------------------------------------------------------------

function userName(f: PyFaker): string {
  const first = f.faker.person.firstName().toLowerCase().replace(/[^a-z0-9]/g, '');
  const last = f.faker.person.lastName().toLowerCase().replace(/[^a-z0-9]/g, '');
  switch (f.int(0, 6)) {
    case 0:
      return `${last}.${first}`;
    case 1:
      return `${first}.${last}`;
    case 2:
      return `${first}${f.int(0, 99)}`;
    case 3:
      return `${first[0] ?? 'x'}${last}`;
    case 4:
      return `${last}${first[0] ?? 'x'}`;
    case 5:
      return f.bothify(`${first}##`);
    default:
      return `${first}${last}`;
  }
}
function domainWord(f: PyFaker): string {
  return f.faker.person.lastName().toLowerCase().replace(/[^a-z0-9]/g, '') || f.loremWord();
}
function domainName(f: PyFaker, levels = 1): string {
  if (levels < 1) throw valueError('levels must be greater than or equal to 1');
  const parts = [domainWord(f)];
  for (let i = 1; i < levels; i++) parts.unshift(f.loremWord());
  return `${parts.join('.')}.${f.pick(TLDS)}`;
}

def('user_name', [], (f) => userName(f));
def('email', [['safe', true], ['domain', null]], (f, p) => {
  const domain = p.domain ?? (truthy(p.safe) ? f.pick(SAFE_DOMAINS) : f.pick([...FREE_EMAIL_DOMAINS, domainName(f)]));
  return `${userName(f)}@${domain}`;
});
def('safe_email', [], (f) => `${userName(f)}@${f.pick(SAFE_DOMAINS)}`);
def('free_email', [], (f) => `${userName(f)}@${f.pick(FREE_EMAIL_DOMAINS)}`);
def('company_email', [], (f) => `${userName(f)}@${domainName(f)}`);
def('ascii_email', [], (f) => `${userName(f)}@${f.pick([...FREE_EMAIL_DOMAINS, domainName(f)])}`);
def('ascii_safe_email', [], (f) => `${userName(f)}@${f.pick(SAFE_DOMAINS)}`);
def('ascii_free_email', [], (f) => `${userName(f)}@${f.pick(FREE_EMAIL_DOMAINS)}`);
def('ascii_company_email', [], (f) => `${userName(f)}@${domainName(f)}`);
def('free_email_domain', [], (f) => f.pick(FREE_EMAIL_DOMAINS));
def('safe_domain_name', [], (f) => f.pick(SAFE_DOMAINS));
def('domain_name', [['levels', 1]], (f, p) => domainName(f, p.levels));
def('domain_word', [], (f) => domainWord(f));
def('hostname', [['levels', 1]], (f, p) => `${f.pick(['db', 'srv', 'desktop', 'laptop', 'lt', 'email', 'web'])}-${f.int(0, 99).toString().padStart(2, '0')}.${p.levels < 1 ? '' : domainName(f, p.levels)}`.replace(/\.$/, ''));
def('tld', [], (f) => f.pick(TLDS));
def('url', [['schemes', null]], (f, p) => {
  const schemes = p.schemes === null ? ['http', 'https'] : toList(p.schemes);
  const scheme = schemes.length ? `${f.pick(schemes)}://` : '';
  return `${scheme}www.${domainName(f)}/`;
});
def('uri_page', [], (f) => f.pick(URI_PAGES));
def('uri_path', [['deep', null]], (f, p) => {
  const deep = p.deep ?? f.int(1, 3);
  return Array.from({ length: deep }, () => f.pick(URI_PATHS)).join('/');
});
def('uri_extension', [], (f) => f.pick(URI_EXTENSIONS));
def('uri', [['schemes', null], ['deep', null]], (f, p) => {
  const schemes = p.schemes === null ? ['http', 'https'] : toList(p.schemes);
  const deep = p.deep ?? f.int(1, 3);
  const path = Array.from({ length: deep }, () => f.pick(URI_PATHS)).join('/');
  return `${f.pick(schemes)}://www.${domainName(f)}/${path}/${f.pick(URI_PAGES)}${f.pick(URI_EXTENSIONS)}`;
});
def('slug', [['value', null]], (f, p) => {
  const v = (p.value ?? Array.from({ length: f.int(2, 4) }, () => f.loremWord()).join(' ')) as string;
  return v.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[-\s]+/g, '-');
});
def('image_url', [['width', null], ['height', null], ['placeholder_url', null]], (f, p) => {
  const w = p.width ?? f.int(1, 1024);
  const h = p.height ?? f.int(1, 1024);
  if (p.placeholder_url) return String(p.placeholder_url).replace('{width}', String(w)).replace('{height}', String(h));
  return f.pick([`https://picsum.photos/${w}/${h}`, `https://dummyimage.com/${w}x${h}`, `https://placekitten.com/${w}/${h}`]);
});
def('ipv4', [['network', false], ['address_class', null], ['private', null]], (f, p) => {
  if (p.private === true) return METHODS.ipv4_private.impl(f, { network: p.network, address_class: p.address_class });
  if (p.private === false) return METHODS.ipv4_public.impl(f, { network: p.network, address_class: p.address_class });
  const ip = f.faker.internet.ipv4();
  return truthy(p.network) ? `${ip.split('.').slice(0, 3).join('.')}.0/${f.int(8, 32)}` : ip;
});
def('ipv4_private', [['network', false], ['address_class', null]], (f, p) => {
  const ip = f.pick([`10.${f.int(0, 255)}.${f.int(0, 255)}.${f.int(0, 255)}`, `172.${f.int(16, 31)}.${f.int(0, 255)}.${f.int(0, 255)}`, `192.168.${f.int(0, 255)}.${f.int(0, 255)}`]);
  return truthy(p.network) ? `${ip}/${f.int(8, 32)}` : ip;
});
def('ipv4_public', [['network', false], ['address_class', null]], (f, p) => {
  let ip: string;
  do ip = f.faker.internet.ipv4();
  while (/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|22[4-9]\.|2[3-5]\d\.)/.test(ip));
  return truthy(p.network) ? `${ip}/${f.int(8, 32)}` : ip;
});
def('ipv4_network_class', [], (f) => f.pick(['a', 'b', 'c']));
def('ipv6', [['network', false]], (f, p) => (truthy(p.network) ? `${f.faker.internet.ipv6()}/${f.int(0, 128)}` : f.faker.internet.ipv6()));
def('mac_address', [['multicast', false]], (f, p) => {
  const bytes = Array.from({ length: 6 }, () => f.int(0, 255));
  bytes[0] = truthy(p.multicast) ? bytes[0] | 1 : bytes[0] & 0xfe;
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join(':');
});
def('port_number', [['is_system', false], ['is_user', false], ['is_dynamic', false]], (f, p) => {
  if (truthy(p.is_system)) return f.int(0, 1023);
  if (truthy(p.is_user)) return f.int(1024, 49151);
  if (truthy(p.is_dynamic)) return f.int(49152, 65535);
  return f.int(0, 65535);
});
def('http_method', [], (f) => f.pick(HTTP_METHODS));
def('http_status_code', [['include_unassigned', true]], (f, p) => (truthy(p.include_unassigned) ? f.int(100, 599) : f.pick(HTTP_STATUS)));
def('iana_id', [], (f) => String(f.int(1, 8888888)));
def('ripe_id', [], (f) => f.numerify('ORG-' + f.lexify('????', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') + '#-RIPE'));
def('nic_handle', [['suffix', 'FAKE']], (f, p) => f.lexify('??', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') + f.int(1, 9999) + '-' + p.suffix);
def('nic_handles', [['count', 1], ['suffix', '????']], (f, p) => Array.from({ length: p.count }, () => f.lexify('??', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') + f.int(1, 9999) + '-' + f.lexify(p.suffix, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')));
def('dga', [['year', null], ['month', null], ['day', null], ['tld', null], ['length', null]], (f, p) => {
  const len = p.length ?? f.int(2, 63);
  return f.lexify('?'.repeat(len), 'abcdefghijklmnopqrstuvwxyz') + '.' + (p.tld ?? f.pick(TLDS));
});
def('emoji', [], (f) => f.faker.internet.emoji());
def('user_agent', [], (f) => f.faker.internet.userAgent());
def('chrome', [['version_from', 13], ['version_to', 63], ['build_from', 800], ['build_to', 899]], (f, p) =>
  `Mozilla/5.0 (${METHODS.linux_platform_token.impl(f, {})}) AppleWebKit/${f.int(531, 536)}.${f.int(0, 2)} (KHTML, like Gecko) Chrome/${f.int(p.version_from, p.version_to)}.0.${f.int(p.build_from, p.build_to)}.0 Safari/${f.int(531, 536)}.${f.int(0, 2)}`,
);
def('firefox', [], (f) => `Mozilla/5.0 (${METHODS.windows_platform_token.impl(f, {})}; rv:1.9.${f.int(0, 2)}.20) Gecko/${f.int(2010, 2024)}0${f.int(1, 9)}${f.int(10, 28)} Firefox/${f.int(3, 120)}.0`);
def('safari', [], (f) => `Mozilla/5.0 (${METHODS.mac_platform_token.impl(f, {})}) AppleWebKit/${f.int(531, 535)}.${f.int(1, 50)}.${f.int(1, 7)} (KHTML, like Gecko) Version/${f.int(4, 17)}.0.${f.int(1, 5)} Safari/${f.int(531, 535)}.${f.int(1, 50)}.${f.int(1, 7)}`);
def('opera', [], (f) => `Opera/${f.int(8, 9)}.${f.int(10, 99)}.(${METHODS.linux_platform_token.impl(f, {})}; ${f.pick(LOCALES_LIST).replace('_', '-')}) Presto/2.${f.int(5, 12)}.${f.int(160, 355)} Version/${f.int(10, 12)}.00`);
def('internet_explorer', [], (f) => `Mozilla/5.0 (compatible; MSIE ${f.int(5, 11)}.0; ${METHODS.windows_platform_token.impl(f, {})}; Trident/${f.int(3, 5)}.${f.int(0, 1)})`);
def('windows_platform_token', [], (f) => f.pick(WINDOWS_TOKENS));
def('linux_platform_token', [], (f) => `X11; Linux ${f.pick(LINUX_PROCESSORS)}`);
def('mac_platform_token', [], (f) => `Macintosh; ${f.pick(MAC_PROCESSORS)} Mac OS X 10_${f.int(5, 15)}_${f.int(0, 9)}`);
def('android_platform_token', [], (f) => `Android ${f.pick(['4.4', '5.0', '6.0', '7.0', '8.0', '9', '10', '11', '12', '13', '14'])}`);
def('ios_platform_token', [], (f) => `${f.pick(['iPhone', 'iPad', 'iPod'])}; CPU iPhone OS ${f.int(9, 17)}_${f.int(0, 4)} like Mac OS X`);
def('linux_processor', [], (f) => f.pick(LINUX_PROCESSORS));
def('mac_processor', [], (f) => f.pick(['U; Intel', 'U; PPC', 'Intel', 'PPC']));
def('password', [['length', 10], ['special_chars', true], ['digits', true], ['upper_case', true], ['lower_case', true]], (f, p) => {
  const pools: string[] = [];
  if (truthy(p.special_chars)) pools.push('!@#$%^&*()_+');
  if (truthy(p.digits)) pools.push('0123456789');
  if (truthy(p.upper_case)) pools.push('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  if (truthy(p.lower_case)) pools.push('abcdefghijklmnopqrstuvwxyz');
  if (!pools.length) throw valueError('at least one character set is required');
  if (p.length < pools.length) throw valueError('Required length is shorter than required characters');
  const chars = pools.map((pool) => pool[f.int(0, pool.length - 1)]);
  const all = pools.join('');
  while (chars.length < p.length) chars.push(all[f.int(0, all.length - 1)]);
  return f.faker.helpers.shuffle(chars).join('');
});

// ---------------------------------------------------------------------------
// company / job
// ---------------------------------------------------------------------------

def('company', [], (f) => {
  if (!f.isEnglish) return f.faker.company.name();
  const ln = () => f.faker.person.lastName();
  switch (f.int(0, 2)) {
    case 0:
      return `${ln()} ${f.pick(COMPANY_SUFFIXES)}`;
    case 1:
      return `${ln()}-${ln()}`;
    default:
      return `${ln()}, ${ln()} and ${ln()}`;
  }
});
def('company_suffix', [], (f) => f.pick(COMPANY_SUFFIXES));
def('catch_phrase', [], (f) => f.faker.company.catchPhrase());
def('bs', [], (f) => f.faker.company.buzzPhrase());

// ---------------------------------------------------------------------------
// lorem
// ---------------------------------------------------------------------------

function wordList(f: PyFaker, ext: unknown): string[] | null {
  return ext === null || ext === undefined ? null : (toList(ext) as string[]);
}
function oneWord(f: PyFaker, ext: string[] | null): string {
  return ext ? f.pick(ext) : f.loremWord();
}
function randomizeNb(f: PyFaker, n: number): number {
  return Math.max(1, Math.round((n * f.int(60, 140)) / 100));
}
function sentence(f: PyFaker, nbWords: number, variable: boolean, ext: string[] | null): string {
  if (nbWords <= 0) return '';
  const n = variable ? randomizeNb(f, nbWords) : nbWords;
  const words = Array.from({ length: n }, () => oneWord(f, ext));
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return words.join(' ') + SENTENCE_END;
}
function paragraph(f: PyFaker, nb: number, variable: boolean, ext: string[] | null): string {
  if (nb <= 0) return '';
  const n = variable ? randomizeNb(f, nb) : nb;
  return Array.from({ length: n }, () => sentence(f, 6, true, ext)).join(' ');
}

def('word', [['part_of_speech', null], ['ext_word_list', null]], (f, p) => {
  const ext = wordList(f, p.ext_word_list);
  if (ext) return f.pick(ext);
  if (p.part_of_speech) {
    const w = (f.faker.word as any)[p.part_of_speech];
    if (typeof w === 'function') return w.call(f.faker.word);
    throw valueError(`${p.part_of_speech} is not recognized as a part of speech.`);
  }
  return f.loremWord();
});
def('words', [['nb', 3], ['ext_word_list', null], ['part_of_speech', null], ['unique', false]], (f, p) => {
  const ext = wordList(f, p.ext_word_list);
  if (truthy(p.unique)) {
    const pool = ext ?? Array.from({ length: Math.max(50, p.nb * 4) }, () => f.loremWord());
    return f.faker.helpers.arrayElements([...new Set(pool)], p.nb);
  }
  return Array.from({ length: p.nb }, () => oneWord(f, ext));
});
def('sentence', [['nb_words', 6], ['variable_nb_words', true], ['ext_word_list', null]], (f, p) => sentence(f, p.nb_words, truthy(p.variable_nb_words), wordList(f, p.ext_word_list)));
def('sentences', [['nb', 3], ['ext_word_list', null]], (f, p) => Array.from({ length: p.nb }, () => sentence(f, 6, true, wordList(f, p.ext_word_list))));
def('paragraph', [['nb_sentences', 3], ['variable_nb_sentences', true], ['ext_word_list', null]], (f, p) => paragraph(f, p.nb_sentences, truthy(p.variable_nb_sentences), wordList(f, p.ext_word_list)));
def('paragraphs', [['nb', 3], ['ext_word_list', null]], (f, p) => Array.from({ length: p.nb }, () => paragraph(f, 3, true, wordList(f, p.ext_word_list))));
function text(f: PyFaker, maxChars: number, ext: string[] | null): string {
  if (maxChars < 5) throw valueError('text() can only generate text of at least 5 characters');
  let out = '';
  if (maxChars < 25) {
    while (!out) {
      let words = '';
      while (true) {
        const w = oneWord(f, ext);
        if (words.length + w.length + 1 > maxChars - 1) break;
        words = words ? `${words} ${w}` : w;
      }
      if (words) out = words[0].toUpperCase() + words.slice(1) + '.';
    }
    return out;
  }
  if (maxChars < 100) {
    while (!out) {
      let s = '';
      while (true) {
        const sn = sentence(f, 6, true, ext);
        if (s.length + sn.length + 1 > maxChars) break;
        s = s ? `${s} ${sn}` : sn;
      }
      out = s;
    }
    return out;
  }
  const paras: string[] = [];
  let len = 0;
  while (true) {
    const pg = paragraph(f, 3, true, ext);
    if (len + pg.length + (paras.length ? 1 : 0) > maxChars) break;
    paras.push(pg);
    len += pg.length + (paras.length > 1 ? 1 : 0);
  }
  return paras.length ? paras.join('\n') : sentence(f, 6, true, ext).slice(0, maxChars);
}
def('text', [['max_nb_chars', 200], ['ext_word_list', null]], (f, p) => text(f, p.max_nb_chars, wordList(f, p.ext_word_list)));
def('texts', [['nb_texts', 3], ['max_nb_chars', 200], ['ext_word_list', null]], (f, p) => Array.from({ length: p.nb_texts }, () => text(f, p.max_nb_chars, wordList(f, p.ext_word_list))));
def('get_words_list', [['part_of_speech', null], ['ext_word_list', null]], (f, p) => (p.ext_word_list ? toList(p.ext_word_list) : Array.from({ length: 100 }, () => f.loremWord())));

// ---------------------------------------------------------------------------
// python provider
// ---------------------------------------------------------------------------

def('pybool', [['truth_probability', 50]], (f, p) => f.int(1, 100) <= p.truth_probability);
def('boolean', [['chance_of_getting_true', 50]], (f, p) => f.int(1, 100) <= p.chance_of_getting_true);
def('null_boolean', [], (f) => f.pick([null, true, false]));
def('pyint', [['min_value', 0], ['max_value', 9999], ['step', 1]], (f, p) => {
  const steps = Math.floor((p.max_value - p.min_value) / p.step);
  return p.min_value + f.int(0, steps) * p.step;
});
def('random_int', [['min', 0], ['max', 9999], ['step', 1]], (f, p) => {
  const steps = Math.floor((p.max - p.min) / p.step);
  if (steps < 0) throw valueError(`empty range for randrange(${p.min}, ${p.max + 1}, ${p.step})`);
  return p.min + f.int(0, steps) * p.step;
});
function pyfloat(f: PyFaker, p: Record<string, any>): number {
  const { left_digits, right_digits, positive, min_value, max_value } = p;
  if (left_digits !== null && left_digits < 0) throw valueError('A float number cannot have less than 0 digits in its integer part');
  if (right_digits !== null && right_digits < 0) throw valueError('A float number cannot have less than 0 digits in its fractional part');
  if (min_value !== null && max_value !== null && min_value > max_value) throw valueError('Min value cannot be greater than max value');
  const rd = right_digits ?? f.int(0, 15);
  let value: number;
  if (min_value !== null || max_value !== null) {
    const lo = min_value ?? (positive ? 0 : -(10 ** (left_digits ?? 15)));
    const hi = max_value ?? 10 ** (left_digits ?? 15);
    value = lo + (hi - lo) * f.float01();
    if (positive && value <= 0) value = Math.max(lo, 10 ** -rd);
  } else {
    const ld = left_digits ?? f.int(1, 15);
    const intPart = ld === 0 ? 0 : f.int(0, 10 ** ld - 1);
    const frac = rd === 0 ? 0 : f.int(0, 10 ** rd - 1) / 10 ** rd;
    value = intPart + frac;
    const sign = positive ? 1 : f.int(0, 1) ? 1 : -1;
    value *= sign;
    if (positive && value === 0) value = 10 ** -Math.max(rd, 1);
  }
  return Number(value.toFixed(Math.min(rd, 15)));
}
const FLOAT_PARAMS: ParamSpec = [['left_digits', null], ['right_digits', null], ['positive', null], ['min_value', null], ['max_value', null]];
def('pyfloat', FLOAT_PARAMS, (f, p) => pyfloat(f, p));
def('pydecimal', FLOAT_PARAMS, (f, p) => pyfloat(f, p));
def('pystr', [['min_chars', null], ['max_chars', 20], ['prefix', ''], ['suffix', '']], (f, p) => {
  const n = p.min_chars === null ? p.max_chars : f.int(p.min_chars, p.max_chars);
  return p.prefix + f.lexify('?'.repeat(n)) + p.suffix;
});
def('pystr_format', [['string_format', '?#-###{{random_int}}{{random_letter}}'], ['letters', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ']], (f, p) => f.bothify(parseTemplate(f, p.string_format), p.letters));
function pyValue(f: PyFaker): unknown {
  switch (f.int(0, 5)) {
    case 0:
      return METHODS.pystr.impl(f, { min_chars: null, max_chars: 20, prefix: '', suffix: '' });
    case 1:
      return f.int(0, 9999);
    case 2:
      return pyfloat(f, { left_digits: null, right_digits: null, positive: null, min_value: null, max_value: null });
    case 3:
      return f.int(0, 1) === 1;
    case 4:
      return `${userName(f)}@${f.pick(SAFE_DOMAINS)}`;
    default:
      return `https://www.${domainName(f)}/`;
  }
}
const COLLECTION_PARAMS: ParamSpec = [['nb_elements', 10], ['variable_nb_elements', true], ['value_types', null], ['allowed_types', null]];
const collectionSize = (f: PyFaker, p: Record<string, any>) => (truthy(p.variable_nb_elements) ? randomizeNb(f, p.nb_elements) : p.nb_elements);
def('pylist', COLLECTION_PARAMS, (f, p) => Array.from({ length: collectionSize(f, p) }, () => pyValue(f)));
def('pytuple', COLLECTION_PARAMS, (f, p) => makeTuple(Array.from({ length: collectionSize(f, p) }, () => pyValue(f))));
def('pyset', COLLECTION_PARAMS, (f, p) => new PySet(Array.from({ length: collectionSize(f, p) }, () => pyValue(f))));
def('pyiterable', COLLECTION_PARAMS, (f, p) => Array.from({ length: collectionSize(f, p) }, () => pyValue(f)));
def('pydict', COLLECTION_PARAMS, (f, p) => PyDict.fromEntries(Array.from({ length: collectionSize(f, p) }, () => [f.loremWord(), pyValue(f)])));
def('pyobject', [['object_type', null]], (f) => pyValue(f));
def('pystruct', [['count', 10], ['value_types', null], ['allowed_types', null]], (f, p) => {
  const list = Array.from({ length: p.count }, () => pyValue(f));
  const d = PyDict.fromEntries(Array.from({ length: p.count }, () => [f.loremWord(), pyValue(f)]));
  const nested = PyDict.fromEntries(Array.from({ length: p.count }, (_x, i) => [f.loremWord(), PyDict.fromEntries([[i, pyValue(f)]])]));
  return makeTuple([list, d, nested]);
});
def('enum', ['enum_cls'], (f, p) => f.pick(Object.values(p.enum_cls as object)));

// ---------------------------------------------------------------------------
// base provider (random_*)
// ---------------------------------------------------------------------------

def('random_digit', [], (f) => f.int(0, 9));
def('random_digit_not_null', [], (f) => f.int(1, 9));
def('random_digit_above_two', [], (f) => f.int(2, 9));
def('random_digit_or_empty', [], (f) => (f.int(0, 1) ? f.int(0, 9) : ''));
def('random_digit_not_null_or_empty', [], (f) => (f.int(0, 1) ? f.int(1, 9) : ''));
def('random_number', [['digits', null], ['fix_len', false]], (f, p) => {
  const digits = p.digits ?? f.int(1, 9);
  if (digits < 0) throw valueError('The digit parameter must be greater than or equal to 0.');
  if (truthy(p.fix_len)) return digits === 0 ? 0 : f.int(10 ** (digits - 1), 10 ** digits - 1);
  return f.int(0, 10 ** digits - 1);
});
def('random_letter', [], (f) => f.lexify('?'));
def('random_letters', [['length', 16]], (f, p) => Array.from({ length: p.length }, () => f.lexify('?')));
def('random_lowercase_letter', [], (f) => f.lexify('?', 'abcdefghijklmnopqrstuvwxyz'));
def('random_uppercase_letter', [], (f) => f.lexify('?', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'));

function elementsOf(v: unknown): { items: unknown[]; weights: number[] | null } {
  if (v instanceof PyDict) return { items: v.keys(), weights: v.values() as number[] };
  if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(Symbol.iterator in (v as object))) {
    return { items: Object.keys(v as object), weights: Object.values(v as object) as number[] };
  }
  return { items: toList(v), weights: null };
}
function weightedPick(f: PyFaker, items: unknown[], weights: number[]): unknown {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = f.float01() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}
const DEFAULT_ELEMENTS = makeTuple(['a', 'b', 'c']);
def('random_element', [['elements', DEFAULT_ELEMENTS]], (f, p) => {
  const { items, weights } = elementsOf(p.elements);
  if (!items.length) throw new PyException('IndexError', 'Cannot choose from an empty sequence');
  return weights ? weightedPick(f, items, weights) : f.pick(items);
});
function randomElements(f: PyFaker, p: Record<string, any>): unknown[] {
  const { items, weights } = elementsOf(p.elements);
  const unique = truthy(p.unique);
  const length = p.length ?? f.int(1, items.length);
  if (unique && length > items.length) throw valueError('Sample length cannot be longer than the number of unique elements to pick from.');
  if (unique) {
    if (!weights || p.use_weighting === false) return f.faker.helpers.arrayElements(items, length);
    const pool = [...items];
    const ws = [...weights];
    const out: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const v = weightedPick(f, pool, ws);
      const idx = pool.indexOf(v);
      pool.splice(idx, 1);
      ws.splice(idx, 1);
      out.push(v);
    }
    return out;
  }
  return Array.from({ length }, () => (weights && p.use_weighting !== false ? weightedPick(f, items, weights) : f.pick(items)));
}
def('random_elements', [['elements', DEFAULT_ELEMENTS], ['length', null], ['unique', false], ['use_weighting', null]], (f, p) => randomElements(f, p));
def('random_choices', [['elements', DEFAULT_ELEMENTS], ['length', null]], (f, p) => randomElements(f, { ...p, unique: false }));
def('random_sample', [['elements', DEFAULT_ELEMENTS], ['length', null]], (f, p) => randomElements(f, { ...p, unique: true }));
def('randomize_nb_elements', [['number', 10], ['le', false], ['ge', false], ['min', null], ['max', null]], (f, p) => {
  if (truthy(p.le) && truthy(p.ge)) return p.number;
  const lo = truthy(p.ge) ? 100 : 60;
  const hi = truthy(p.le) ? 100 : 140;
  let n = Math.trunc((p.number * f.int(lo, hi)) / 100);
  if (p.min !== null && n < p.min) n = p.min;
  if (p.max !== null && n > p.max) n = p.max;
  return n;
});
def('numerify', [['text', '###']], (f, p) => f.numerify(p.text));
def('lexify', [['text', '????'], ['letters', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ']], (f, p) => f.lexify(p.text, p.letters));
def('bothify', [['text', '## ??'], ['letters', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ']], (f, p) => f.bothify(p.text, p.letters));
def('hexify', [['text', '^^^^'], ['upper', false]], (f, p) => {
  const digits = truthy(p.upper) ? '0123456789ABCDEF' : '0123456789abcdef';
  return (p.text as string).replace(/\^/g, () => digits[f.int(0, 15)]);
});
def('language_code', [], (f) => f.pick(LANGUAGE_CODES));
def('locale', [], (f) => f.pick(LOCALES_LIST));

function parseTemplate(f: PyFaker, text: string): string {
  return text.replace(/\{\{\s*(\w+)(?::(.*?))?\s*\}\}/g, (_m, name: string, group?: string) => {
    const fn = f.__getattr__(name);
    if (typeof fn !== 'function') throw new PyException('AttributeError', `Unknown formatter '${name}'`);
    const kwargs = group ? f.argumentGroups.get(group.trim()) ?? {} : {};
    return String(callValue(fn, [], kwargs));
  });
}
def('parse', ['text'], (f, p) => parseTemplate(f, p.text));
def('format', ['formatter'], (f, p) => {
  const fn = f.__getattr__(p.formatter);
  if (typeof fn !== 'function') throw new PyException('AttributeError', `Unknown formatter '${p.formatter}'`);
  const args = (p['*args'] as unknown[]) ?? [];
  return callValue(fn, args, p['**kwargs'] as Record<string, unknown>);
}, true);

// ---------------------------------------------------------------------------
// date / time
// ---------------------------------------------------------------------------

function randBetweenUs(f: PyFaker, start: number, end: number): number {
  if (end < start) throw valueError('empty range for _rand_seconds: start datetime must be before than end datetime');
  const span = end - start;
  return start + Math.floor(f.float01() * (span + 1));
}

function dateTimeBetween(f: PyFaker, start: unknown, end: unknown, tz: unknown): PyDateTime {
  const now = f.nowUs();
  const s = toEpochMicros(start, now);
  const e = toEpochMicros(end, now);
  // Python Faker returns whole seconds
  const us = Math.floor(randBetweenUs(f, s, e) / US_PER_SEC) * US_PER_SEC;
  return localDateTime(Math.max(s, Math.min(e, us)), tz);
}

function dateBetweenOrdinals(f: PyFaker, start: number, end: number): PyDate {
  if (end < start) throw valueError('empty range: start date must be before end date');
  return PyDate.fromOrdinal(f.int(start, end));
}

const EPOCH_US = 0;
function untilNow(f: PyFaker, end: unknown): number {
  return end === null || end === undefined ? f.nowUs() : toEpochMicros(end, f.nowUs());
}

def('unix_time', [['end_datetime', null], ['start_datetime', null]], (f, p) => {
  const s = p.start_datetime === null ? EPOCH_US : toEpochMicros(p.start_datetime, f.nowUs());
  return Math.floor(randBetweenUs(f, s, untilNow(f, p.end_datetime)) / US_PER_SEC);
});
def('date_time', [['tzinfo', null], ['end_datetime', null]], (f, p) => localDateTime(Math.floor(randBetweenUs(f, EPOCH_US, untilNow(f, p.end_datetime)) / US_PER_SEC) * US_PER_SEC, p.tzinfo));
def('date_time_ad', [['tzinfo', null], ['end_datetime', null], ['start_datetime', null]], (f, p) => {
  const minUs = new PyDateTime(1, 1, 1).epochMicros();
  const s = p.start_datetime === null ? minUs : toEpochMicros(p.start_datetime, f.nowUs());
  const us = Math.floor(randBetweenUs(f, s, untilNow(f, p.end_datetime)) / US_PER_SEC) * US_PER_SEC;
  return p.tzinfo instanceof PyTimezone ? PyDateTime.fromEpochMicros(us, p.tzinfo) : PyDateTime.fromEpochMicros(us);
});
def('date_object', [['end_datetime', null]], (f, p) => localDateTime(randBetweenUs(f, EPOCH_US, untilNow(f, p.end_datetime)), null).date());
def('date', [['pattern', '%Y-%m-%d'], ['end_datetime', null]], (f, p) => strftime(p.pattern, localDateTime(randBetweenUs(f, EPOCH_US, untilNow(f, p.end_datetime)), null)));
def('time', [['pattern', '%H:%M:%S'], ['end_datetime', null]], (f, p) => strftime(p.pattern, localDateTime(randBetweenUs(f, EPOCH_US, untilNow(f, p.end_datetime)), null)));
def('time_object', [['end_datetime', null]], (f, p) => localDateTime(Math.floor(randBetweenUs(f, EPOCH_US, untilNow(f, p.end_datetime)) / US_PER_SEC) * US_PER_SEC, null).time());
def('time_delta', [['end_datetime', null]], (f, p) => {
  const now = f.nowUs();
  const end = p.end_datetime === null ? now : toEpochMicros(p.end_datetime, now);
  const span = end - now;
  const us = span >= 0 ? randBetweenUs(f, 0, span) : -randBetweenUs(f, 0, -span);
  return PyTimedelta.fromMicros(Math.trunc(us / US_PER_SEC) * US_PER_SEC);
});
def('iso8601', [['tzinfo', null], ['end_datetime', null], ['sep', 'T'], ['timespec', 'auto']], (f, p) => {
  const dt = localDateTime(Math.floor(randBetweenUs(f, EPOCH_US, untilNow(f, p.end_datetime)) / US_PER_SEC) * US_PER_SEC, p.tzinfo);
  return dt.isoformat(makeKwargs({ sep: p.sep, timespec: p.timespec }));
});
def('date_time_between', [['start_date', '-30y'], ['end_date', 'now'], ['tzinfo', null]], (f, p) => dateTimeBetween(f, p.start_date, p.end_date, p.tzinfo));
def('date_time_between_dates', [['datetime_start', null], ['datetime_end', null], ['tzinfo', null]], (f, p) => dateTimeBetween(f, p.datetime_start, p.datetime_end, p.tzinfo));
def('date_between', [['start_date', '-30y'], ['end_date', 'today']], (f, p) => dateBetweenOrdinals(f, toOrdinal(p.start_date), toOrdinal(p.end_date)));
def('date_between_dates', [['date_start', null], ['date_end', null]], (f, p) => dateBetweenOrdinals(f, toOrdinal(p.date_start), toOrdinal(p.date_end)));
def('future_date', [['end_date', '+30d'], ['tzinfo', null]], (f, p) => dateBetweenOrdinals(f, PyDate.today().ordinal() + 1, toOrdinal(p.end_date)));
def('past_date', [['start_date', '-30d'], ['tzinfo', null]], (f, p) => dateBetweenOrdinals(f, toOrdinal(p.start_date), PyDate.today().ordinal() - 1));
def('future_datetime', [['end_date', '+30d'], ['tzinfo', null]], (f, p) => dateTimeBetween(f, '+1s', p.end_date, p.tzinfo));
def('past_datetime', [['start_date', '-30d'], ['tzinfo', null]], (f, p) => dateTimeBetween(f, p.start_date, '-1s', p.tzinfo));
def('date_of_birth', [['tzinfo', null], ['minimum_age', 0], ['maximum_age', 115]], (f, p) => {
  if (p.minimum_age < 0) throw valueError('minimum_age must be greater than or equal to 0');
  if (p.maximum_age < 0) throw valueError('maximum_age must be greater than or equal to 0');
  if (p.maximum_age < p.minimum_age) throw valueError('minimum_age must be less than or equal to maximum_age');
  const today = PyDate.today();
  const shiftYears = (years: number) => {
    const y = today.year - years;
    const day = today.month === 2 && today.day === 29 && !((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 28 : today.day;
    return new PyDate(y, today.month, day).ordinal();
  };
  const end = shiftYears(p.minimum_age);
  const start = shiftYears(p.maximum_age + 1) + 1;
  return dateBetweenOrdinals(f, start, end);
});
function thisPeriod(f: PyFaker, start: PyDate, end: PyDate, before: boolean, after: boolean): PyDate {
  const today = PyDate.today().ordinal();
  if (before && after) return dateBetweenOrdinals(f, start.ordinal(), end.ordinal() - 1);
  if (!before && after) return dateBetweenOrdinals(f, Math.min(today + 1, end.ordinal() - 1), end.ordinal() - 1);
  if (before && !after) return dateBetweenOrdinals(f, start.ordinal(), Math.max(today - 1, start.ordinal()));
  return PyDate.today();
}
function thisPeriodDt(f: PyFaker, start: PyDateTime, end: PyDateTime, before: boolean, after: boolean, tz: unknown): PyDateTime {
  const now = PyDateTime.now();
  if (before && after) return dateTimeBetween(f, start, end, tz);
  if (!before && after) return dateTimeBetween(f, now, end, tz);
  if (before && !after) return dateTimeBetween(f, start, now, tz);
  return now;
}
function periodBounds(kind: 'century' | 'decade' | 'year' | 'month'): [PyDateTime, PyDateTime] {
  const t = PyDate.today();
  switch (kind) {
    case 'century': {
      const y = t.year - (t.year % 100);
      return [new PyDateTime(y, 1, 1), new PyDateTime(y + 100, 1, 1)];
    }
    case 'decade': {
      const y = t.year - (t.year % 10);
      return [new PyDateTime(y, 1, 1), new PyDateTime(y + 10, 1, 1)];
    }
    case 'year':
      return [new PyDateTime(t.year, 1, 1), new PyDateTime(t.year + 1, 1, 1)];
    case 'month': {
      const ny = t.month === 12 ? t.year + 1 : t.year;
      const nm = t.month === 12 ? 1 : t.month + 1;
      return [new PyDateTime(t.year, t.month, 1), new PyDateTime(ny, nm, 1)];
    }
  }
}
for (const kind of ['century', 'decade', 'year', 'month'] as const) {
  def(`date_this_${kind}`, [['before_today', true], ['after_today', false]], (f, p) => {
    const [s, e] = periodBounds(kind);
    return thisPeriod(f, s.date(), e.date(), truthy(p.before_today), truthy(p.after_today));
  });
  def(`date_time_this_${kind}`, [['before_now', true], ['after_now', false], ['tzinfo', null]], (f, p) => {
    const [s, e] = periodBounds(kind);
    return thisPeriodDt(f, s, e, truthy(p.before_now), truthy(p.after_now), p.tzinfo);
  });
}
def('time_series', [['start_date', '-30d'], ['end_date', 'now'], ['precision', null], ['distrib', null], ['tzinfo', null]], (f, p) => {
  const now = f.nowUs();
  const s = toEpochMicros(p.start_date, now);
  const e = toEpochMicros(p.end_date, now);
  const precisionUs = p.precision === null ? (e - s) / 30 : (p.precision instanceof PyTimedelta ? p.precision.totalMicros : p.precision * US_PER_SEC);
  const out: unknown[] = [];
  for (let t = s; t <= e; t += precisionUs) {
    const dt = localDateTime(t, p.tzinfo);
    out.push(makeTuple([dt, p.distrib ? callValue(p.distrib, [dt]) : f.float01()]));
  }
  return out;
});
def('am_pm', [], (f) => (f.int(0, 1) ? 'AM' : 'PM'));
def('day_of_month', [], (f) => strftime('%d', localDateTime(randBetweenUs(f, EPOCH_US, f.nowUs()), null)));
def('day_of_week', [], (f) => strftime('%A', localDateTime(randBetweenUs(f, EPOCH_US, f.nowUs()), null)));
def('month', [], (f) => strftime('%m', localDateTime(randBetweenUs(f, EPOCH_US, f.nowUs()), null)));
def('month_name', [], (f) => strftime('%B', localDateTime(randBetweenUs(f, EPOCH_US, f.nowUs()), null)));
def('year', [], (f) => strftime('%Y', localDateTime(randBetweenUs(f, EPOCH_US, f.nowUs()), null)));
def('century', [], (f) => f.pick(['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX', 'XXI']));
def('timezone', [], (f) => f.pick(TIMEZONES));
def('pytimezone', [], () => new PyTimezone(PyTimedelta.fromMicros(0)));

// ---------------------------------------------------------------------------
// misc: uuid, hashes, binary
// ---------------------------------------------------------------------------

function randomHex(f: PyFaker, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += f.int(0, 15).toString(16);
  return s;
}
def('uuid4', [['cast_to', 'str']], (f, p) => {
  const h = randomHex(f, 32);
  const hex = h.slice(0, 12) + '4' + h.slice(13, 16) + ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16) + h.slice(17);
  const u = new PyUUID(hex);
  if (p.cast_to === null) return u;
  if (typeof p.cast_to === 'function') return callValue(p.cast_to, [u]);
  return u.__str__();
});
def('md5', [['raw_output', false]], (f, p) => {
  const h = createHash('md5').update(String(f.float01())).digest();
  return truthy(p.raw_output) ? new Uint8Array(h) : h.toString('hex');
});
def('sha1', [['raw_output', false]], (f, p) => {
  const h = createHash('sha1').update(String(f.float01())).digest();
  return truthy(p.raw_output) ? new Uint8Array(h) : h.toString('hex');
});
def('sha256', [['raw_output', false]], (f, p) => {
  const h = createHash('sha256').update(String(f.float01())).digest();
  return truthy(p.raw_output) ? new Uint8Array(h) : h.toString('hex');
});
def('binary', [['length', 1048576]], (f, p) => Uint8Array.from({ length: p.length }, () => f.int(0, 255)));

// ---------------------------------------------------------------------------
// bank / finance
// ---------------------------------------------------------------------------

def('iban', [], (f) => f.faker.finance.iban({ formatted: false, countryCode: f.isEnUS ? 'GB' : undefined }));
def('bban', [], (f) => f.faker.finance.iban({ formatted: false, countryCode: 'GB' }).slice(4));
def('swift', [['length', null], ['primary', false], ['use_dataset', false]], (f, p) => {
  const len = p.length ?? f.pick([8, 11]);
  const bic = f.faker.finance.bic({ includeBranchCode: len === 11 });
  return truthy(p.primary) && len === 11 ? bic.slice(0, 8) + 'XXX' : bic;
});
def('swift8', [['use_dataset', false]], (f) => f.faker.finance.bic({ includeBranchCode: false }));
def('swift11', [['primary', false], ['use_dataset', false]], (f, p) => {
  const bic = f.faker.finance.bic({ includeBranchCode: true });
  return truthy(p.primary) ? bic.slice(0, 8) + 'XXX' : bic;
});
def('aba', [], (f) => f.faker.finance.routingNumber());
def('bank_country', [], (f) => (f.isEnUS ? 'GB' : f.faker.location.countryCode()));
const CARD_TYPES: Record<string, { name: string; issuer: string; cvv: number }> = {
  maestro: { name: 'Maestro', issuer: 'maestro', cvv: 3 },
  mastercard: { name: 'Mastercard', issuer: 'mastercard', cvv: 3 },
  visa16: { name: 'VISA 16 digit', issuer: 'visa', cvv: 3 },
  visa13: { name: 'VISA 13 digit', issuer: 'visa', cvv: 3 },
  visa19: { name: 'VISA 19 digit', issuer: 'visa', cvv: 3 },
  amex: { name: 'American Express', issuer: 'amex', cvv: 4 },
  discover: { name: 'Discover', issuer: 'discover', cvv: 3 },
  diners: { name: 'Diners Club / Carte Blanche', issuer: 'diners_club', cvv: 3 },
  jcb15: { name: 'JCB 15 digit', issuer: 'jcb', cvv: 3 },
  jcb16: { name: 'JCB 16 digit', issuer: 'jcb', cvv: 3 },
};
function cardType(f: PyFaker, t: unknown): { name: string; issuer: string; cvv: number } {
  if (t === null || t === undefined) return f.pick(Object.values(CARD_TYPES));
  const key = String(t);
  const c = CARD_TYPES[key] ?? CARD_TYPES[key === 'visa' ? 'visa16' : key === 'jcb' ? 'jcb16' : key];
  if (!c) throw valueError(`Unknown card type ${key}`);
  return c;
}
def('credit_card_number', [['card_type', null]], (f, p) => f.faker.finance.creditCardNumber(cardType(f, p.card_type).issuer).replace(/-/g, ''));
def('credit_card_provider', [['card_type', null]], (f, p) => cardType(f, p.card_type).name);
def('credit_card_security_code', [['card_type', null]], (f, p) => f.numerify('#'.repeat(cardType(f, p.card_type).cvv)));
def('credit_card_expire', [['start', 'now'], ['end', '+10y'], ['date_format', '%m/%y']], (f, p) => strftime(p.date_format, dateTimeBetween(f, p.start, p.end, null)));
def('credit_card_full', [['card_type', null]], (f, p) => {
  const c = cardType(f, p.card_type);
  const number = f.faker.finance.creditCardNumber(c.issuer).replace(/-/g, '');
  const exp = strftime('%m/%y', dateTimeBetween(f, 'now', '+10y', null));
  return `${c.name}\n${f.faker.person.fullName()}\n${number} ${exp}\nCVC: ${f.numerify('#'.repeat(c.cvv))}\n`;
});
def('currency', [], (f) => {
  const c = f.faker.finance.currency();
  return makeTuple([c.code, c.name]);
});
def('currency_code', [], (f) => f.faker.finance.currencyCode());
def('currency_name', [], (f) => f.faker.finance.currencyName());
def('currency_symbol', [['code', null]], (f) => f.faker.finance.currencySymbol() || '$');
def('cryptocurrency', [], (f) => makeTuple(f.pick(CRYPTOCURRENCIES)));
def('cryptocurrency_code', [], (f) => f.pick(CRYPTOCURRENCIES)[0]);
def('cryptocurrency_name', [], (f) => f.pick(CRYPTOCURRENCIES)[1]);
def('pricetag', [], (f) => '$' + f.faker.number.float({ min: 0, max: 10000, fractionDigits: 2 }).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

// ---------------------------------------------------------------------------
// color
// ---------------------------------------------------------------------------

def('color_name', [], (f) => f.pick(COLOR_NAMES));
def('safe_color_name', [], (f) => f.pick(SAFE_COLOR_NAMES));
def('hex_color', [], (f) => '#' + f.int(1, 16777215).toString(16).padStart(6, '0'));
def('safe_hex_color', [], (f) => {
  const c = f.int(0, 255).toString(16).padStart(2, '0').slice(0, 1);
  const d = f.int(0, 255).toString(16).padStart(2, '0').slice(0, 1);
  const e = f.int(0, 255).toString(16).padStart(2, '0').slice(0, 1);
  return `#${c}${c}${d}${d}${e}${e}`;
});
def('rgb_color', [], (f) => `${f.int(0, 255)},${f.int(0, 255)},${f.int(0, 255)}`);
def('rgb_css_color', [], (f) => `rgb(${f.int(0, 255)},${f.int(0, 255)},${f.int(0, 255)})`);
def('color', [['hue', null], ['luminosity', null], ['color_format', 'hex']], (f, p) => {
  const fmt = p.color_format;
  const rgb = [f.int(0, 255), f.int(0, 255), f.int(0, 255)];
  if (fmt === 'rgb') return `rgb(${rgb.join(', ')})`;
  if (fmt === 'hsl' || fmt === 'hsv') return `${fmt}(${f.int(0, 359)}, ${f.int(0, 100)}, ${f.int(0, 100)})`;
  return '#' + rgb.map((x) => x.toString(16).padStart(2, '0')).join('');
});
def('color_rgb', [['hue', null], ['luminosity', null]], (f) => makeTuple([f.int(0, 255), f.int(0, 255), f.int(0, 255)]));
def('color_rgb_float', [['hue', null], ['luminosity', null]], (f) => makeTuple([f.float01(), f.float01(), f.float01()]));
def('color_hsl', [['hue', null], ['luminosity', null]], (f) => makeTuple([f.int(0, 359), f.int(0, 100), f.int(0, 100)]));
def('color_hsv', [['hue', null], ['luminosity', null]], (f) => makeTuple([f.int(0, 359), f.int(0, 100), f.int(0, 100)]));

// ---------------------------------------------------------------------------
// file
// ---------------------------------------------------------------------------

def('file_extension', [['category', null]], (f, p) => f.pick(FILE_EXTENSIONS[p.category ?? f.pick(Object.keys(FILE_EXTENSIONS))] ?? FILE_EXTENSIONS.text));
def('file_name', [['category', null], ['extension', null]], (f, p) => {
  const ext = p.extension ?? f.pick(FILE_EXTENSIONS[p.category ?? f.pick(Object.keys(FILE_EXTENSIONS))] ?? FILE_EXTENSIONS.text);
  const name = f.loremWord();
  return ext === '' ? name : `${name}.${ext}`;
});
def('file_path', [['depth', 1], ['category', null], ['extension', null], ['absolute', true], ['file_system_rule', 'linux']], (f, p) => {
  const exts = p.extension === null ? null : Array.isArray(p.extension) ? p.extension : [p.extension];
  const ext = exts ? f.pick(exts) : f.pick(FILE_EXTENSIONS[p.category ?? f.pick(Object.keys(FILE_EXTENSIONS))] ?? FILE_EXTENSIONS.text);
  const parts = Array.from({ length: p.depth }, () => f.loremWord());
  const file = ext === '' ? f.loremWord() : `${f.loremWord()}.${ext}`;
  if (p.file_system_rule === 'windows') return (truthy(p.absolute) ? 'C:\\' : '') + [...parts, file].join('\\');
  return (truthy(p.absolute) ? '/' : '') + [...parts, file].join('/');
});
def('mime_type', [['category', null]], (f, p) => f.pick(MIME_TYPES[p.category ?? f.pick(Object.keys(MIME_TYPES))] ?? MIME_TYPES.text));
def('unix_device', [['prefix', null]], (f, p) => `/dev/${p.prefix ?? f.pick(['sd', 'vd', 'xvd'])}${f.lexify('?', 'abcdefghijklmnopqrstuvwxyz')}`);
def('unix_partition', [['prefix', null]], (f, p) => `/dev/${p.prefix ?? f.pick(['sd', 'vd', 'xvd'])}${f.lexify('?', 'abcdefghijklmnopqrstuvwxyz')}${f.int(1, 9)}`);

// ---------------------------------------------------------------------------
// barcode / isbn / automotive / ssn / misc
// ---------------------------------------------------------------------------

function eanChecksum(digits: string): number {
  const weights = digits.length === 12 ? [1, 3] : [3, 1];
  const sum = [...digits].reduce((acc, d, i) => acc + Number(d) * weights[i % 2], 0);
  return (10 - (sum % 10)) % 10;
}
function ean(f: PyFaker, length: number, prefixes: unknown[] = []): string {
  if (length !== 8 && length !== 13) throw valueError('Barcode length must be 8 or 13');
  const prefix = prefixes.length ? String(f.pick(prefixes)) : '';
  let body = prefix + f.numerify('#'.repeat(length - 1 - prefix.length));
  body = body.slice(0, length - 1);
  return body + eanChecksum(body);
}
def('ean', [['length', 13], ['prefixes', makeTuple([])]], (f, p) => ean(f, p.length, toList(p.prefixes)));
def('ean8', [['prefixes', makeTuple([])]], (f, p) => ean(f, 8, toList(p.prefixes)));
def('ean13', [['prefixes', makeTuple([])], ['leading_zero', null]], (f, p) => ean(f, 13, toList(p.prefixes).length ? toList(p.prefixes) : p.leading_zero === true ? ['0'] : p.leading_zero === false ? [String(f.int(1, 9))] : []));
def('localized_ean', [['length', 13]], (f, p) => ean(f, p.length, f.isEnUS ? ['00', '01', '02', '03', '04', '05', '06', '07', '08', '09'] : []));
def('localized_ean8', [], (f) => ean(f, 8, f.isEnUS ? ['0'] : []));
def('localized_ean13', [], (f) => ean(f, 13, f.isEnUS ? ['00', '01', '02', '03', '04', '05', '06', '07', '08', '09'] : []));
def('upc_a', [['upc_ae_mode', false], ['base', null], ['number_system_digit', null]], (f, p) => {
  const body = (p.number_system_digit ?? f.int(0, 1)).toString() + (p.base ?? f.numerify('##########'));
  const sum = [...body].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return body + ((10 - (sum % 10)) % 10);
});
def('upc_e', [['base', null], ['number_system_digit', null], ['safe_mode', true]], (f, p) => (p.number_system_digit ?? f.int(0, 1)).toString() + (p.base ?? f.numerify('######')) + f.int(0, 9));
function isbn13(f: PyFaker, sep: string): string {
  const prefix = f.pick(['978', '979']);
  const group = String(f.int(0, 1));
  const registrant = f.numerify('#'.repeat(f.int(2, 5)));
  const publication = f.numerify('#'.repeat(9 - group.length - registrant.length));
  const digits = prefix + group + registrant + publication;
  const sum = [...digits].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  const check = (10 - (sum % 10)) % 10;
  return [prefix, group, registrant, publication, String(check)].join(sep);
}
def('isbn13', [['separator', '-']], (f, p) => isbn13(f, p.separator));
def('isbn10', [['separator', '-']], (f, p) => {
  const group = String(f.int(0, 1));
  const registrant = f.numerify('#'.repeat(f.int(2, 5)));
  const publication = f.numerify('#'.repeat(9 - group.length - registrant.length));
  const digits = group + registrant + publication;
  const sum = [...digits].reduce((acc, d, i) => acc + Number(d) * (10 - i), 0);
  const r = (11 - (sum % 11)) % 11;
  return [group, registrant, publication, r === 10 ? 'X' : String(r)].join(p.separator);
});
def('sbn9', [['separator', '-']], (f, p) => {
  const registrant = f.numerify('#'.repeat(f.int(2, 4)));
  const publication = f.numerify('#'.repeat(8 - registrant.length));
  const digits = registrant + publication;
  const sum = [...digits].reduce((acc, d, i) => acc + Number(d) * (9 - i), 0);
  const r = (11 - (sum % 11)) % 11;
  return [registrant, publication, r === 10 ? 'X' : String(r)].join(p.separator);
});
def('license_plate', [], (f) => (f.isEnUS ? f.bothify(f.pick(['???-####', '###-???', '#??-####', '?##-???', '### ???', '?? #####']), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') : f.faker.vehicle.vrm()));
def('vin', [], (f) => f.faker.vehicle.vin());
def('ssn', [['taxpayer_identification_number_type', 'SSN']], (f, p) => {
  const t = p.taxpayer_identification_number_type;
  if (t === 'ITIN') return METHODS.itin.impl(f, {});
  if (t === 'EIN') return METHODS.ein.impl(f, {});
  if (t === 'INVALID_SSN') return METHODS.invalid_ssn.impl(f, {});
  let area: number;
  do area = f.int(1, 899);
  while (area === 666);
  return `${String(area).padStart(3, '0')}-${String(f.int(1, 99)).padStart(2, '0')}-${String(f.int(1, 9999)).padStart(4, '0')}`;
});
def('itin', [], (f) => `9${f.numerify('##')}-${f.pick(['70', '75', '80', '85', '90', '92', '95'])}-${f.numerify('####')}`);
def('ein', [], (f) => `${f.pick(['01', '02', '03', '04', '05', '06', '10', '12', '20', '30', '45', '52', '61', '71', '83', '95', '98'])}-${f.numerify('#######')}`);
def('invalid_ssn', [], (f) => `${f.pick(['000', '666', '9' + f.numerify('##')])}-${f.numerify('##')}-${f.numerify('####')}`);
def('doi', [], (f) => `10.${f.int(1000, 9999)}/${f.lexify('?????????', 'abcdefghijklmnopqrstuvwxyz0123456789')}`);
def('passport_number', [], (f) => f.bothify('?########', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'));
def('passport_dob', [], (f) => METHODS.date_of_birth.impl(f, { tzinfo: null, minimum_age: 0, maximum_age: 115 }));
def('passport_gender', [['seed', 0]], (f) => f.pick(['M', 'F', 'X']));
def('passport_owner', [['gender', 'X']], (f, p) => makeTuple([f.faker.person.firstName(p.gender === 'M' ? 'male' : p.gender === 'F' ? 'female' : undefined), f.faker.person.lastName()]));
def('passport_dates', [['birthday', null]], (f, p) => {
  const bday = (p.birthday as PyDate | null) ?? PyDate.today();
  const issue = dateBetweenOrdinals(f, PyDate.today().ordinal() - 3650, PyDate.today().ordinal());
  const exp = PyDate.fromOrdinal(issue.ordinal() + 3652);
  return makeTuple([bday.strftime('%d %b %Y'), issue.strftime('%d %b %Y'), exp.strftime('%d %b %Y')]);
});
def('passport_full', [], (f) => {
  const g = f.pick(['M', 'F', 'X']);
  const first = f.faker.person.firstName(g === 'M' ? 'male' : g === 'F' ? 'female' : undefined);
  const last = f.faker.person.lastName();
  const dob = METHODS.date_of_birth.impl(f, { tzinfo: null, minimum_age: 0, maximum_age: 115 }) as PyDate;
  return `${first}\n${last}\n${g}\n${dob.strftime('%d %b %Y')}\n${f.bothify('?########', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')}\n`;
});
def('simple_profile', [['sex', null]], (f, p) => {
  const sex = p.sex ?? f.pick(['F', 'M']);
  return PyDict.fromObject({
    username: userName(f),
    name: f.faker.person.fullName({ sex: sex === 'F' ? 'female' : 'male' }),
    sex,
    address: METHODS.address.impl(f, {}),
    mail: `${userName(f)}@${f.pick(FREE_EMAIL_DOMAINS)}`,
    birthdate: METHODS.date_of_birth.impl(f, { tzinfo: null, minimum_age: 0, maximum_age: 115 }),
  });
});
def('profile', [['fields', null], ['sex', null]], (f, p) => {
  const simple = METHODS.simple_profile.impl(f, { sex: p.sex }) as PyDict;
  const full = PyDict.fromObject({
    job: f.faker.person.jobTitle(),
    company: f.faker.company.name(),
    ssn: METHODS.ssn.impl(f, { taxpayer_identification_number_type: 'SSN' }),
    residence: METHODS.address.impl(f, {}),
    current_location: makeTuple([f.faker.location.latitude({ precision: 6 }), f.faker.location.longitude({ precision: 6 })]),
    blood_group: f.pick(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']),
    website: Array.from({ length: f.int(1, 4) }, () => `https://www.${domainName(f)}/`),
  });
  for (const [k, v] of simple.entries()) full.set(k, v);
  if (p.fields) {
    const keep = new Set(toList(p.fields));
    return PyDict.fromEntries(full.entries().filter(([k]) => keep.has(k)));
  }
  return full;
});
def('json', [['data_columns', null], ['num_rows', 10], ['indent', null], ['cls', null]], (f, p) => {
  const rows = Array.from({ length: p.num_rows }, () => ({ name: f.faker.person.fullName(), residency: METHODS.address.impl(f, {}) }));
  return JSON.stringify(p.num_rows === 1 ? rows[0] : rows, null, p.indent ?? undefined);
});
function dsv(f: PyFaker, delimiter: string, p: Record<string, any>): string {
  const cols: string[] = p.data_columns ? (toList(p.data_columns) as string[]) : ['{{name}}', '{{address}}'];
  const lines: string[] = [];
  const quote = (s: string) => (/[",\n\r\t|]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  if (p.header) lines.push((truthy(p.include_row_ids) ? ['ID', ...toList(p.header)] : toList(p.header)).map((x) => quote(String(x))).join(delimiter));
  for (let i = 1; i <= p.num_rows; i++) {
    const row = cols.map((c) => parseTemplate(f, c));
    if (truthy(p.include_row_ids)) row.unshift(String(i));
    lines.push(row.map(quote).join(delimiter));
  }
  return lines.join('\r\n') + '\r\n';
}
const DSV_PARAMS: ParamSpec = [['header', null], ['data_columns', makeTuple(['{{name}}', '{{address}}'])], ['num_rows', 10], ['include_row_ids', false]];
def('csv', DSV_PARAMS, (f, p) => dsv(f, ',', p));
def('tsv', DSV_PARAMS, (f, p) => dsv(f, '\t', p));
def('psv', DSV_PARAMS, (f, p) => dsv(f, '|', p));
def('dsv', [['dialect', 'faker-csv'], ...DSV_PARAMS], (f, p) => dsv(f, (p['**kwargs'] as any)?.delimiter ?? ',', p), true);

// ---------------------------------------------------------------------------
// faker_education shim (community provider `faker_education(SchoolProvider)`)
// ---------------------------------------------------------------------------

const SCHOOL_LEVELS = ['Elementary', 'Middle', 'High', 'K-8', 'Primary', 'Secondary'];
const SCHOOL_NAME_SUFFIX: Record<string, string> = { Elementary: 'Elementary School', Middle: 'Middle School', High: 'High School', 'K-8': 'Academy', Primary: 'Primary School', Secondary: 'Secondary School' };

export class SchoolProvider {
  constructor(private readonly generator: PyFaker) {}
  private pickLevel(): string {
    return this.generator.pick(SCHOOL_LEVELS);
  }
  school_name(): string {
    const f = this.generator;
    const base = f.int(0, 1) ? f.faker.person.lastName() : f.faker.location.city();
    return `${base} ${SCHOOL_NAME_SUFFIX[this.pickLevel()]}`;
  }
  school_nces_id(): string {
    return this.generator.numerify('############');
  }
  school_district(): string {
    const f = this.generator;
    return `${f.faker.location.city()} ${f.pick(['School District', 'Unified School District', 'Independent School District', 'Public Schools', 'County Schools'])}`;
  }
  school_level(): string {
    return this.pickLevel();
  }
  school_type(): string {
    return this.generator.pick(SCHOOL_TYPES);
  }
  school_state(): string {
    return this.generator.pick(Object.keys(US_STATES));
  }
  school_object(): PyDict {
    return PyDict.fromObject({
      school: this.school_name(),
      nces_id: this.school_nces_id(),
      district: this.school_district(),
      level: this.school_level(),
      type: this.school_type(),
      state: this.school_state(),
    });
  }
}

/** JS stand-ins for Python community provider packages. */
export const COMMUNITY_PROVIDER_MODULES: Record<string, Record<string, unknown>> = {
  faker_education: { __name__: 'faker_education', SchoolProvider },
};

// ---------------------------------------------------------------------------
// misc / generator helpers
// ---------------------------------------------------------------------------

def('fixed_width', [['data_columns', null], ['num_rows', 10], ['align', 'left']], (f, p) => {
  const cols: unknown[] = p.data_columns === null ? [makeTuple([20, 'name']), makeTuple([3, 'pyint', PyDict.fromObject({ max_value: 20 })])] : toList(p.data_columns);
  const lines: string[] = [];
  for (let i = 0; i < p.num_rows; i++) {
    let line = '';
    for (const c of cols) {
      const [width, name, kw] = toList(c) as [number, string, unknown];
      const fn = f.__getattr__(name);
      if (typeof fn !== 'function') throw new PyException('AttributeError', `Unknown formatter '${name}'`);
      const kwargs = kw instanceof PyDict ? (kw.toObject() as Record<string, unknown>) : ((kw as Record<string, unknown>) ?? {});
      const v = String(callValue(fn, [], kwargs)).slice(0, width);
      line += p.align === 'right' ? v.padStart(width) : p.align === 'middle' ? v.padStart(Math.floor((width + v.length) / 2)).padEnd(width) : v.padEnd(width);
    }
    lines.push(line);
  }
  return lines.join('\n');
});
def('json_bytes', [['data_columns', null], ['num_rows', 10], ['indent', null], ['cls', null]], (f, p) => new TextEncoder().encode(METHODS.json.impl(f, p) as string));
def('xml', [['nb_elements', 10], ['variable_nb_elements', true], ['value_types', null], ['allowed_types', null]], (f, p) => {
  const d = METHODS.pydict.impl(f, p) as PyDict;
  const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = d.entries().map(([k, v]) => `<${k}>${esc(String(v))}</${k}>`).join('');
  const root = f.loremWord();
  return `<?xml version="1.0" encoding="utf-8"?>\n<${root}>${body}</${root}>`;
});
def('image', [['size', makeTuple([256, 256])], ['image_format', 'png'], ['hue', null], ['luminosity', null]], (f, p) => {
  const [w, h] = toList(p.size) as number[];
  const [r, g, b] = [f.int(0, 255), f.int(0, 255), f.int(0, 255)];
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  const crcTable = Array.from({ length: 256 }, (_v, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(strToU8(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(deflateSync(raw))), chunk('IEND', new Uint8Array())];
  const total = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
  let o = 0;
  for (const x of parts) {
    total.set(x, o);
    o += x.length;
  }
  return total;
});
function archiveFiles(f: PyFaker, p: Record<string, any>): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  const n = p.num_files ?? 1;
  const minSize = p.min_file_size ?? 4096;
  const total = p.uncompressed_size ?? 65536;
  const per = Math.max(minSize, Math.floor(total / n));
  for (let i = 0; i < n; i++) files[`${f.loremWord()}_${i}.txt`] = strToU8(f.lexify('?'.repeat(per)));
  return files;
}
const ARCHIVE_PARAMS: ParamSpec = [['uncompressed_size', 65536], ['num_files', 1], ['min_file_size', 4096], ['compression', null]];
def('zip', ARCHIVE_PARAMS, (f, p) => zipSync(archiveFiles(f, p)));
def('tar', ARCHIVE_PARAMS, (f, p) => {
  const files = archiveFiles(f, p);
  const blocks: Uint8Array[] = [];
  for (const [name, data] of Object.entries(files)) {
    const h = new Uint8Array(512);
    const put = (str: string, off: number) => h.set(strToU8(str), off);
    put(name.slice(0, 99), 0);
    put('0000644\0', 100);
    put('0000000\0', 108);
    put('0000000\0', 116);
    put(data.length.toString(8).padStart(11, '0') + '\0', 124);
    put(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136);
    put('        ', 148);
    put('0', 156);
    put('ustar\0' + '00', 257);
    const sum = h.reduce((a, b) => a + b, 0);
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const b of blocks) {
    out.set(b, o);
    o += b.length;
  }
  return out;
});
def('get_providers', [], (f) => [...new Set([...Object.keys(METHODS), ...f.customNames()])]);
def('provider', ['name'], () => null);
def('items', [], (f) => [makeTuple([f.localeName, f])]);
def('seed_locale', ['locale', ['seed', null]], (f, p) => {
  f.seed(p.seed);
  return null;
});
def('set_arguments', ['group', ['argument', null], ['value', null]], (f, p) => {
  const g = f.argumentGroups.get(p.group) ?? {};
  if (p.argument instanceof PyDict) Object.assign(g, p.argument.toObject());
  else if (p.argument !== null && typeof p.argument === 'object') Object.assign(g, p.argument);
  else if (p.argument !== null) g[p.argument] = p.value;
  f.argumentGroups.set(p.group, g);
  return null;
});
def('get_arguments', ['group', ['argument', null]], (f, p) => {
  const g = f.argumentGroups.get(p.group);
  if (!g) return null;
  return p.argument === null ? PyDict.fromObject(g) : (g[p.argument] ?? null);
});
def('del_arguments', ['group', ['argument', null]], (f, p) => {
  const g = f.argumentGroups.get(p.group);
  if (!g) return null;
  if (p.argument === null) {
    f.argumentGroups.delete(p.group);
    return PyDict.fromObject(g);
  }
  const v = g[p.argument] ?? null;
  delete g[p.argument];
  return v;
});
def('get_formatter', ['formatter'], (f, p) => {
  const fn = f.__getattr__(p.formatter);
  if (typeof fn !== 'function') throw new PyException('AttributeError', `Unknown formatter '${p.formatter}' with locale '${f.localeName}'`);
  return fn;
});
def('set_formatter', ['name', 'formatter'], (f, p) => {
  f.setCustom(p.name, p.formatter);
  return null;
});

/** Names of the Python Faker methods implemented natively. */
export function pyFakerMethodNames(): string[] {
  return Object.keys(METHODS).sort();
}

export { US_STATES };
