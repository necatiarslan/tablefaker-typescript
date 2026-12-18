/**
 * Emulation of Python's `datetime` module: date, datetime, time, timedelta,
 * timezone. Naive values are plain calendar fields (no timezone); aware values
 * carry a fixed-offset `timezone`.
 */
import { NOT_IMPLEMENTED, PY_NAME, PyException, bindParams, makeTuple, pyRepr, splitKwargs, typeError, valueError } from '../values.js';

export const MINYEAR = 1;
export const MAXYEAR = 9999;
const US_PER_SEC = 1_000_000;
const US_PER_DAY = 86_400_000_000;
const EPOCH_ORDINAL = 719163; // date(1970, 1, 1).toordinal()

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_BEFORE_MONTH = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
export const MONTH_ABBR = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const DAY_ABBR = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}
export function daysInMonth(y: number, m: number): number {
  return m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m];
}
function daysBeforeYear(y: number): number {
  const p = y - 1;
  return p * 365 + Math.floor(p / 4) - Math.floor(p / 100) + Math.floor(p / 400);
}
function daysBeforeMonth(y: number, m: number): number {
  return DAYS_BEFORE_MONTH[m] + (m > 2 && isLeap(y) ? 1 : 0);
}
export function ymdToOrd(y: number, m: number, d: number): number {
  return daysBeforeYear(y) + daysBeforeMonth(y, m) + d;
}
const DI400Y = daysBeforeYear(401);
const DI100Y = daysBeforeYear(101);
const DI4Y = daysBeforeYear(5);
export function ordToYmd(n: number): [number, number, number] {
  n -= 1;
  const n400 = Math.floor(n / DI400Y);
  n = n - n400 * DI400Y;
  let year = n400 * 400 + 1;
  const n100 = Math.floor(n / DI100Y);
  n = n - n100 * DI100Y;
  const n4 = Math.floor(n / DI4Y);
  n = n - n4 * DI4Y;
  const n1 = Math.floor(n / 365);
  n = n - n1 * 365;
  year += n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = DAYS_BEFORE_MONTH[month] + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= DAYS_IN_MONTH[month] + (month === 2 && leap ? 1 : 0);
  }
  return [year, month, n - preceding + 1];
}

function checkInt(v: unknown, name: string): number {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw typeError(`'${typeof v === 'number' ? 'float' : typeof v}' object cannot be interpreted as an integer (${name})`);
  return v;
}

function checkDate(y: number, m: number, d: number): void {
  if (y < MINYEAR || y > MAXYEAR) throw valueError(`year ${y} is out of range`);
  if (m < 1 || m > 12) throw valueError('month must be in 1..12');
  if (d < 1 || d > daysInMonth(y, m)) throw valueError('day is out of range for month');
}

function checkTime(h: number, mi: number, s: number, us: number): void {
  if (h < 0 || h > 23) throw valueError('hour must be in 0..23');
  if (mi < 0 || mi > 59) throw valueError('minute must be in 0..59');
  if (s < 0 || s > 59) throw valueError('second must be in 0..59');
  if (us < 0 || us > 999999) throw valueError('microsecond must be in 0..999999');
}

function pad(n: number, w = 2): string {
  const s = String(Math.abs(n)).padStart(w, '0');
  return n < 0 ? '-' + s : s;
}

function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function named(fn: (...a: any[]) => any, name: string) {
  (fn as any)[PY_NAME] = name;
  return fn;
}

// ---------------------------------------------------------------------------
// timedelta
// ---------------------------------------------------------------------------

export class PyTimedelta {
  readonly __class_name__ = 'timedelta';
  readonly days: number;
  readonly seconds: number;
  readonly microseconds: number;

  /** Build from total microseconds split into whole days + microseconds-within. */
  constructor(days: number, micros: number) {
    let d = days;
    let us = micros;
    if (us >= US_PER_DAY || us < 0) {
      const extra = Math.floor(us / US_PER_DAY);
      d += extra;
      us -= extra * US_PER_DAY;
    }
    if (Math.abs(d) > 999999999) throw new PyException('OverflowError', `days=${d}; must have magnitude <= 999999999`);
    this.days = d;
    this.seconds = Math.floor(us / US_PER_SEC);
    this.microseconds = us - this.seconds * US_PER_SEC;
  }

  static create(args: unknown[], kw: Record<string, unknown>): PyTimedelta {
    const p = bindParams('timedelta', [['days', 0], ['seconds', 0], ['microseconds', 0], ['milliseconds', 0], ['minutes', 0], ['hours', 0], ['weeks', 0]], args, kw);
    const num = (v: unknown) => (typeof v === 'boolean' ? Number(v) : (v as number));
    const days = num(p.days) + num(p.weeks) * 7;
    const wholeDays = Math.trunc(days);
    const fracDays = days - wholeDays;
    const us = fracDays * US_PER_DAY + (num(p.seconds) + num(p.minutes) * 60 + num(p.hours) * 3600) * US_PER_SEC + num(p.microseconds) + num(p.milliseconds) * 1000;
    for (const v of Object.values(p)) if (typeof v !== 'number' && typeof v !== 'boolean') throw typeError(`unsupported type for timedelta component: ${typeof v}`);
    return new PyTimedelta(wholeDays, roundHalfEven(us));
  }

  static fromMicros(us: number): PyTimedelta {
    const d = Math.floor(us / US_PER_DAY);
    return new PyTimedelta(d, us - d * US_PER_DAY);
  }

  get totalMicros(): number {
    return this.days * US_PER_DAY + this.seconds * US_PER_SEC + this.microseconds;
  }

  total_seconds = named(() => this.days * 86400 + this.seconds + this.microseconds / US_PER_SEC, 'total_seconds');

  __add__(o: unknown): unknown {
    if (o instanceof PyTimedelta) return new PyTimedelta(this.days + o.days, this.seconds * US_PER_SEC + this.microseconds + o.seconds * US_PER_SEC + o.microseconds);
    if (o instanceof PyDate) return o.__add__(this);
    return NOT_IMPLEMENTED;
  }
  __radd__(o: unknown): unknown {
    return this.__add__(o);
  }
  __sub__(o: unknown): unknown {
    if (o instanceof PyTimedelta) return this.__add__(o.__neg__());
    return NOT_IMPLEMENTED;
  }
  __rsub__(o: unknown): unknown {
    if (o instanceof PyDate) return o.__sub__(this);
    return NOT_IMPLEMENTED;
  }
  __neg__(): PyTimedelta {
    return new PyTimedelta(-this.days, -(this.seconds * US_PER_SEC + this.microseconds));
  }
  __pos__(): PyTimedelta {
    return this;
  }
  __abs__(): PyTimedelta {
    return this.days < 0 ? this.__neg__() : this;
  }
  __mul__(o: unknown): unknown {
    if (typeof o === 'number' || typeof o === 'boolean') {
      const n = Number(o);
      if (Number.isInteger(n)) {
        const us = (this.seconds * US_PER_SEC + this.microseconds) * n;
        return new PyTimedelta(this.days * n, us);
      }
      return PyTimedelta.fromMicros(roundHalfEven(this.totalMicros * n));
    }
    return NOT_IMPLEMENTED;
  }
  __rmul__(o: unknown): unknown {
    return this.__mul__(o);
  }
  __truediv__(o: unknown): unknown {
    if (o instanceof PyTimedelta) {
      if (o.totalMicros === 0) throw new PyException('ZeroDivisionError', 'division by zero');
      return this.totalMicros / o.totalMicros;
    }
    if (typeof o === 'number') {
      if (o === 0) throw new PyException('ZeroDivisionError', 'division by zero');
      return PyTimedelta.fromMicros(roundHalfEven(this.totalMicros / o));
    }
    return NOT_IMPLEMENTED;
  }
  __floordiv__(o: unknown): unknown {
    if (o instanceof PyTimedelta) {
      if (o.totalMicros === 0) throw new PyException('ZeroDivisionError', 'integer division or modulo by zero');
      return Math.floor(this.totalMicros / o.totalMicros);
    }
    if (typeof o === 'number') return PyTimedelta.fromMicros(Math.floor(this.totalMicros / o));
    return NOT_IMPLEMENTED;
  }
  __mod__(o: unknown): unknown {
    if (o instanceof PyTimedelta) {
      const a = this.totalMicros;
      const b = o.totalMicros;
      return PyTimedelta.fromMicros(a - Math.floor(a / b) * b);
    }
    return NOT_IMPLEMENTED;
  }
  __cmp__(o: unknown): unknown {
    if (!(o instanceof PyTimedelta)) return NOT_IMPLEMENTED;
    return this.days - o.days || this.seconds - o.seconds || this.microseconds - o.microseconds;
  }
  __eq__(o: unknown): unknown {
    if (!(o instanceof PyTimedelta)) return false;
    return this.__cmp__(o) === 0;
  }
  __hash__(): string {
    return `td${this.days}:${this.seconds}:${this.microseconds}`;
  }
  __bool__(): boolean {
    return this.days !== 0 || this.seconds !== 0 || this.microseconds !== 0;
  }
  __str__(): string {
    const mm = Math.floor(this.seconds / 60);
    const hh = Math.floor(mm / 60);
    let s = `${hh}:${pad(mm % 60)}:${pad(this.seconds % 60)}`;
    if (this.days) s = `${this.days} day${Math.abs(this.days) !== 1 ? 's' : ''}, ` + s;
    if (this.microseconds) s += '.' + pad(this.microseconds, 6);
    return s;
  }
  __repr__(): string {
    const parts: string[] = [];
    if (this.days) parts.push(`days=${this.days}`);
    if (this.seconds) parts.push(`seconds=${this.seconds}`);
    if (this.microseconds) parts.push(`microseconds=${this.microseconds}`);
    return `datetime.timedelta(${parts.join(', ') || '0'})`;
  }
  toString(): string {
    return this.__str__();
  }
}

// ---------------------------------------------------------------------------
// timezone
// ---------------------------------------------------------------------------

export class PyTimezone {
  readonly __class_name__ = 'timezone';
  constructor(
    readonly offset: PyTimedelta,
    readonly name: string | null = null,
  ) {
    if (Math.abs(offset.totalMicros) >= US_PER_DAY) throw valueError('offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24)');
  }
  utcoffset = named((_dt?: unknown) => this.offset, 'utcoffset');
  dst = named((_dt?: unknown) => null, 'dst');
  tzname = named((_dt?: unknown): string => {
    if (this.name !== null) return this.name;
    const us = this.offset.totalMicros;
    if (us === 0) return 'UTC';
    const sign = us < 0 ? '-' : '+';
    const a = Math.abs(us);
    const h = Math.floor(a / 3_600_000_000);
    const m = Math.floor((a % 3_600_000_000) / 60_000_000);
    return `UTC${sign}${pad(h)}:${pad(m)}`;
  }, 'tzname');
  __str__(): string {
    return this.tzname();
  }
  __repr__(): string {
    return this.offset.totalMicros === 0 && this.name === null ? 'datetime.timezone.utc' : `datetime.timezone(${this.offset.__repr__()})`;
  }
  __eq__(o: unknown): unknown {
    return o instanceof PyTimezone && o.offset.totalMicros === this.offset.totalMicros;
  }
  __hash__(): string {
    return 'tz' + this.offset.totalMicros;
  }
}

export const UTC = new PyTimezone(new PyTimedelta(0, 0));

function offsetMicros(tz: unknown): number {
  if (tz === null || tz === undefined) return 0;
  if (tz instanceof PyTimezone) return tz.offset.totalMicros;
  const o = (tz as any).utcoffset?.(null);
  return o instanceof PyTimedelta ? o.totalMicros : 0;
}

function formatOffset(us: number, sep: string): string {
  const sign = us < 0 ? '-' : '+';
  let a = Math.abs(us);
  const h = Math.floor(a / 3_600_000_000);
  a -= h * 3_600_000_000;
  const m = Math.floor(a / 60_000_000);
  a -= m * 60_000_000;
  const s = Math.floor(a / 1_000_000);
  const micro = a - s * 1_000_000;
  let out = `${sign}${pad(h)}${sep}${pad(m)}`;
  if (s || micro) out += `${sep}${pad(s)}`;
  if (micro) out += `.${pad(micro, 6)}`;
  return out;
}

// ---------------------------------------------------------------------------
// date
// ---------------------------------------------------------------------------

export class PyDate {
  readonly __class_name__: string = 'date';
  readonly year: number;
  readonly month: number;
  readonly day: number;

  constructor(year: number, month: number, day: number) {
    checkDate(year, month, day);
    this.year = year;
    this.month = month;
    this.day = day;
  }

  static fromOrdinal(n: number): PyDate {
    if (n < 1 || n > 3652059) throw valueError(`ordinal must be in 1..3652059`);
    const [y, m, d] = ordToYmd(n);
    return new PyDate(y, m, d);
  }

  static today(): PyDate {
    const now = new Date();
    return new PyDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  /** From a JS Date, using its UTC calendar fields. */
  static fromJsUTC(d: Date): PyDate {
    return new PyDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  ordinal(): number {
    return ymdToOrd(this.year, this.month, this.day);
  }

  toordinal = named(() => this.ordinal(), 'toordinal');
  weekday = named(() => (this.ordinal() + 6) % 7, 'weekday');
  isoweekday = named(() => ((this.ordinal() + 6) % 7) + 1, 'isoweekday');
  isocalendar = named(() => {
    const [y, w, d] = isoCalendar(this.year, this.month, this.day);
    return makeTuple([y, w, d]);
  }, 'isocalendar');
  isoformat = named((..._a: unknown[]) => `${pad(this.year, 4)}-${pad(this.month)}-${pad(this.day)}`, 'isoformat');
  strftime = named((fmt: string) => strftime(fmt, this), 'strftime');
  ctime = named(() => strftime('%a %b %e %H:%M:%S %Y', this), 'ctime');
  timetuple = named(() => makeTuple([this.year, this.month, this.day, 0, 0, 0, (this.ordinal() + 6) % 7, this.ordinal() - ymdToOrd(this.year, 1, 1) + 1, -1]), 'timetuple');
  replace = named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const p = bindParams('replace', [['year', this.year], ['month', this.month], ['day', this.day]], args, kw);
    return new PyDate(checkInt(p.year, 'year'), checkInt(p.month, 'month'), checkInt(p.day, 'day'));
  }, 'replace');

  __add__(o: unknown): unknown {
    if (o instanceof PyTimedelta) return PyDate.fromOrdinal(this.ordinal() + o.days);
    return NOT_IMPLEMENTED;
  }
  __radd__(o: unknown): unknown {
    return this.__add__(o);
  }
  __sub__(o: unknown): unknown {
    if (o instanceof PyTimedelta) return PyDate.fromOrdinal(this.ordinal() - o.days);
    if (o instanceof PyDate && !(o instanceof PyDateTime)) return new PyTimedelta(this.ordinal() - o.ordinal(), 0);
    return NOT_IMPLEMENTED;
  }
  __cmp__(o: unknown): unknown {
    if (!(o instanceof PyDate) || o instanceof PyDateTime) return NOT_IMPLEMENTED;
    return this.ordinal() - o.ordinal();
  }
  __eq__(o: unknown): unknown {
    if (!(o instanceof PyDate) || o instanceof PyDateTime) return false;
    return this.ordinal() === o.ordinal();
  }
  __hash__(): string {
    return 'd' + this.ordinal();
  }
  __str__(): string {
    return this.isoformat();
  }
  __repr__(): string {
    return `datetime.date(${this.year}, ${this.month}, ${this.day})`;
  }
  __format__(spec: string): string {
    return spec ? this.strftime(spec) : this.__str__();
  }
  toString(): string {
    return this.__str__();
  }
  toJSON(): string {
    return this.isoformat();
  }
  /** JS Date at UTC midnight. */
  toJsDate(): Date {
    const d = new Date(Date.UTC(2000, this.month - 1, this.day));
    d.setUTCFullYear(this.year);
    return d;
  }
}

function isoCalendar(y: number, m: number, d: number): [number, number, number] {
  const isoWeek1Monday = (year: number) => {
    const firstDay = ymdToOrd(year, 1, 1);
    const firstWeekday = (firstDay + 6) % 7;
    let week1Monday = firstDay - firstWeekday;
    if (firstWeekday > 3) week1Monday += 7;
    return week1Monday;
  };
  let year = y;
  let week1Monday = isoWeek1Monday(year);
  const today = ymdToOrd(y, m, d);
  let week = Math.floor((today - week1Monday) / 7);
  let day = (today - week1Monday) % 7;
  if (week < 0) {
    year -= 1;
    week1Monday = isoWeek1Monday(year);
    week = Math.floor((today - week1Monday) / 7);
    day = (today - week1Monday) % 7;
  } else if (week >= 52) {
    if (today >= isoWeek1Monday(year + 1)) {
      year += 1;
      week = 0;
    }
  }
  return [year, week + 1, day + 1];
}

// ---------------------------------------------------------------------------
// time
// ---------------------------------------------------------------------------

export class PyTime {
  readonly __class_name__ = 'time';
  constructor(
    readonly hour = 0,
    readonly minute = 0,
    readonly second = 0,
    readonly microsecond = 0,
    readonly tzinfo: PyTimezone | null = null,
  ) {
    checkTime(hour, minute, second, microsecond);
  }
  get micros(): number {
    return ((this.hour * 60 + this.minute) * 60 + this.second) * US_PER_SEC + this.microsecond;
  }
  isoformat = named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const p = bindParams('isoformat', [['timespec', 'auto']], args, kw);
    return isoTime(this.hour, this.minute, this.second, this.microsecond, p.timespec as string) + (this.tzinfo ? formatOffset(offsetMicros(this.tzinfo), ':') : '');
  }, 'isoformat');
  strftime = named((fmt: string) => strftime(fmt, new PyDateTime(1900, 1, 1, this.hour, this.minute, this.second, this.microsecond, this.tzinfo)), 'strftime');
  replace = named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const p = bindParams('replace', [['hour', this.hour], ['minute', this.minute], ['second', this.second], ['microsecond', this.microsecond], ['tzinfo', this.tzinfo]], args, kw);
    return new PyTime(p.hour as number, p.minute as number, p.second as number, p.microsecond as number, p.tzinfo as PyTimezone | null);
  }, 'replace');
  utcoffset = named(() => (this.tzinfo ? this.tzinfo.offset : null), 'utcoffset');
  __cmp__(o: unknown): unknown {
    if (!(o instanceof PyTime)) return NOT_IMPLEMENTED;
    return this.micros - offsetMicros(this.tzinfo) - (o.micros - offsetMicros(o.tzinfo));
  }
  __eq__(o: unknown): unknown {
    return o instanceof PyTime && this.__cmp__(o) === 0;
  }
  __hash__(): string {
    return 't' + (this.micros - offsetMicros(this.tzinfo));
  }
  __bool__(): boolean {
    return true;
  }
  __str__(): string {
    return this.isoformat();
  }
  __repr__(): string {
    const parts = [this.hour, this.minute];
    if (this.second || this.microsecond) parts.push(this.second);
    if (this.microsecond) parts.push(this.microsecond);
    return `datetime.time(${parts.join(', ')}${this.tzinfo ? ', tzinfo=' + this.tzinfo.__repr__() : ''})`;
  }
  __format__(spec: string): string {
    return spec ? this.strftime(spec) : this.__str__();
  }
  toString(): string {
    return this.__str__();
  }
  toJSON(): string {
    return this.isoformat();
  }
}

function isoTime(h: number, m: number, s: number, us: number, timespec: string): string {
  switch (timespec) {
    case 'hours':
      return pad(h);
    case 'minutes':
      return `${pad(h)}:${pad(m)}`;
    case 'seconds':
      return `${pad(h)}:${pad(m)}:${pad(s)}`;
    case 'milliseconds':
      return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(Math.floor(us / 1000), 3)}`;
    case 'microseconds':
      return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(us, 6)}`;
    case 'auto':
      return us ? `${pad(h)}:${pad(m)}:${pad(s)}.${pad(us, 6)}` : `${pad(h)}:${pad(m)}:${pad(s)}`;
  }
  throw valueError(`Unknown timespec value`);
}

// ---------------------------------------------------------------------------
// datetime
// ---------------------------------------------------------------------------

export class PyDateTime extends PyDate {
  override readonly __class_name__ = 'datetime';
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly microsecond: number;
  readonly tzinfo: PyTimezone | null;

  constructor(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, microsecond = 0, tzinfo: PyTimezone | null = null) {
    super(year, month, day);
    checkTime(hour, minute, second, microsecond);
    this.hour = hour;
    this.minute = minute;
    this.second = second;
    this.microsecond = microsecond;
    this.tzinfo = tzinfo ?? null;
  }

  /** Microseconds within the day. */
  get dayMicros(): number {
    return ((this.hour * 60 + this.minute) * 60 + this.second) * US_PER_SEC + this.microsecond;
  }

  static fromParts(ordinal: number, dayMicros: number, tz: PyTimezone | null = null): PyDateTime {
    if (dayMicros < 0 || dayMicros >= US_PER_DAY) {
      const extra = Math.floor(dayMicros / US_PER_DAY);
      ordinal += extra;
      dayMicros -= extra * US_PER_DAY;
    }
    const [y, m, d] = ordToYmd(ordinal);
    if (y < MINYEAR || y > MAXYEAR) throw new PyException('OverflowError', 'date value out of range');
    const us = dayMicros % US_PER_SEC;
    let secs = (dayMicros - us) / US_PER_SEC;
    const s = secs % 60;
    secs = (secs - s) / 60;
    const mi = secs % 60;
    const h = (secs - mi) / 60;
    return new PyDateTime(y, m, d, h, mi, s, us, tz);
  }

  /** Naive datetime from epoch microseconds, using UTC fields (or the given tz offset). */
  static fromEpochMicros(us: number, tz: PyTimezone | null = null): PyDateTime {
    const shifted = us + offsetMicros(tz);
    const days = Math.floor(shifted / US_PER_DAY);
    return PyDateTime.fromParts(EPOCH_ORDINAL + days, shifted - days * US_PER_DAY, tz);
  }

  /** Epoch microseconds treating naive values as UTC. */
  epochMicros(): number {
    return (this.ordinal() - EPOCH_ORDINAL) * US_PER_DAY + this.dayMicros - offsetMicros(this.tzinfo);
  }

  static now(tz: PyTimezone | null = null): PyDateTime {
    const ms = Date.now();
    if (tz) return PyDateTime.fromEpochMicros(ms * 1000, tz);
    const d = new Date(ms);
    return new PyDateTime(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds() * 1000);
  }

  static fromTimestamp(ts: number, tz: PyTimezone | null = null): PyDateTime {
    const us = roundHalfEven(ts * US_PER_SEC);
    if (tz) return PyDateTime.fromEpochMicros(us, tz);
    const ms = Math.floor(us / 1000);
    const d = new Date(ms);
    return new PyDateTime(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds() * 1000 + (us - ms * 1000));
  }

  date = named(() => new PyDate(this.year, this.month, this.day), 'date');
  time = named(() => new PyTime(this.hour, this.minute, this.second, this.microsecond), 'time');
  timetz = named(() => new PyTime(this.hour, this.minute, this.second, this.microsecond, this.tzinfo), 'timetz');
  utcoffset = named(() => (this.tzinfo ? this.tzinfo.offset : null), 'utcoffset');
  tzname = named(() => (this.tzinfo ? this.tzinfo.tzname() : null), 'tzname');
  dst = named(() => null, 'dst');
  timestamp = named((): number => {
    if (this.tzinfo) return this.epochMicros() / US_PER_SEC;
    const d = new Date(this.year, this.month - 1, this.day, this.hour, this.minute, this.second, 0);
    if (this.year < 100) d.setFullYear(this.year);
    return d.getTime() / 1000 + this.microsecond / US_PER_SEC;
  }, 'timestamp');
  astimezone = named((tz?: unknown): PyDateTime => {
    const target = (tz as PyTimezone | null | undefined) ?? null;
    let epochUs: number;
    if (this.tzinfo) epochUs = this.epochMicros();
    else epochUs = Math.round(this.timestamp() * US_PER_SEC);
    if (!target) {
      const ms = Math.floor(epochUs / 1000);
      const offMin = -new Date(ms).getTimezoneOffset();
      return PyDateTime.fromEpochMicros(epochUs, new PyTimezone(new PyTimedelta(0, offMin * 60 * US_PER_SEC)));
    }
    return PyDateTime.fromEpochMicros(epochUs, target);
  }, 'astimezone');
  override isoformat = named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const p = bindParams('isoformat', [['sep', 'T'], ['timespec', 'auto']], args, kw);
    let s = `${pad(this.year, 4)}-${pad(this.month)}-${pad(this.day)}${p.sep}${isoTime(this.hour, this.minute, this.second, this.microsecond, p.timespec as string)}`;
    if (this.tzinfo) s += formatOffset(offsetMicros(this.tzinfo), ':');
    return s;
  }, 'isoformat');
  override replace = named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    const p = bindParams(
      'replace',
      [['year', this.year], ['month', this.month], ['day', this.day], ['hour', this.hour], ['minute', this.minute], ['second', this.second], ['microsecond', this.microsecond], ['tzinfo', this.tzinfo], ['fold', 0]],
      args,
      kw,
    );
    return new PyDateTime(p.year as number, p.month as number, p.day as number, p.hour as number, p.minute as number, p.second as number, p.microsecond as number, p.tzinfo as PyTimezone | null);
  }, 'replace');
  override timetuple = named(() => makeTuple([this.year, this.month, this.day, this.hour, this.minute, this.second, (this.ordinal() + 6) % 7, this.ordinal() - ymdToOrd(this.year, 1, 1) + 1, -1]), 'timetuple');

  override __add__(o: unknown): unknown {
    if (o instanceof PyTimedelta) {
      return PyDateTime.fromParts(this.ordinal() + o.days, this.dayMicros + o.seconds * US_PER_SEC + o.microseconds, this.tzinfo);
    }
    return NOT_IMPLEMENTED;
  }
  override __sub__(o: unknown): unknown {
    if (o instanceof PyTimedelta) return this.__add__(o.__neg__());
    if (o instanceof PyDateTime) {
      if (!!this.tzinfo !== !!o.tzinfo) throw typeError("can't subtract offset-naive and offset-aware datetimes");
      const days = this.ordinal() - o.ordinal();
      const us = this.dayMicros - offsetMicros(this.tzinfo) - (o.dayMicros - offsetMicros(o.tzinfo));
      return new PyTimedelta(days, us);
    }
    if (o instanceof PyDate) throw typeError("unsupported operand type(s) for -: 'datetime' and 'date'");
    return NOT_IMPLEMENTED;
  }
  override __cmp__(o: unknown): unknown {
    if (!(o instanceof PyDateTime)) {
      if (o instanceof PyDate) throw typeError("can't compare datetime.datetime to datetime.date");
      return NOT_IMPLEMENTED;
    }
    if (!!this.tzinfo !== !!o.tzinfo) throw typeError("can't compare offset-naive and offset-aware datetimes");
    const d = this.ordinal() - o.ordinal();
    const us = this.dayMicros - offsetMicros(this.tzinfo) - (o.dayMicros - offsetMicros(o.tzinfo));
    return d * US_PER_DAY + us;
  }
  override __eq__(o: unknown): unknown {
    if (!(o instanceof PyDateTime)) return false;
    if (!!this.tzinfo !== !!o.tzinfo) return false;
    return this.__cmp__(o) === 0;
  }
  override __hash__(): string {
    return 'dt' + this.epochMicros();
  }
  override __str__(): string {
    return this.isoformat(' ');
  }
  override __repr__(): string {
    const parts = [this.year, this.month, this.day, this.hour, this.minute];
    if (this.second || this.microsecond) parts.push(this.second);
    if (this.microsecond) parts.push(this.microsecond);
    return `datetime.datetime(${parts.join(', ')}${this.tzinfo ? ', tzinfo=' + this.tzinfo.__repr__() : ''})`;
  }
  override toJSON(): string {
    return this.isoformat();
  }
  /** JS Date holding the same wall-clock fields in UTC (aware values are converted to UTC). */
  override toJsDate(): Date {
    return new Date(Math.floor(this.epochMicros() / 1000));
  }
}

// ---------------------------------------------------------------------------
// strftime / strptime
// ---------------------------------------------------------------------------

function weekOfYear(d: PyDate, firstDay: 0 | 1): number {
  const yday = d.ordinal() - ymdToOrd(d.year, 1, 1); // 0-based
  const wday = (d.ordinal() + 6) % 7; // Monday=0
  const w = firstDay === 1 ? wday : (wday + 1) % 7; // days since first weekday
  return Math.floor((yday + 7 - w) / 7);
}

export function strftime(fmt: string, d: PyDate): string {
  const dt = d instanceof PyDateTime ? d : null;
  const h = dt?.hour ?? 0;
  const mi = dt?.minute ?? 0;
  const s = dt?.second ?? 0;
  const us = dt?.microsecond ?? 0;
  const wday = (d.ordinal() + 6) % 7;
  let out = '';
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c !== '%' || i === fmt.length - 1) {
      out += c;
      continue;
    }
    let f = fmt[++i];
    let noPad = false;
    if ((f === '-' || f === '#') && i < fmt.length - 1) {
      noPad = true;
      f = fmt[++i];
    }
    const p = (n: number, w = 2) => (noPad ? String(n) : pad(n, w));
    switch (f) {
      case 'a':
        out += DAY_ABBR[wday];
        break;
      case 'A':
        out += DAY_NAMES[wday];
        break;
      case 'w':
        out += String((wday + 1) % 7);
        break;
      case 'u':
        out += String(wday + 1);
        break;
      case 'd':
        out += p(d.day);
        break;
      case 'e':
        out += noPad ? String(d.day) : String(d.day).padStart(2, ' ');
        break;
      case 'b':
      case 'h':
        out += MONTH_ABBR[d.month];
        break;
      case 'B':
        out += MONTH_NAMES[d.month];
        break;
      case 'm':
        out += p(d.month);
        break;
      case 'y':
        out += p(d.year % 100);
        break;
      case 'Y':
        out += noPad ? String(d.year) : String(d.year).padStart(4, '0');
        break;
      case 'C':
        out += p(Math.floor(d.year / 100));
        break;
      case 'G':
        out += String(isoCalendar(d.year, d.month, d.day)[0]);
        break;
      case 'V':
        out += p(isoCalendar(d.year, d.month, d.day)[1]);
        break;
      case 'H':
        out += p(h);
        break;
      case 'k':
        out += String(h).padStart(2, ' ');
        break;
      case 'I':
        out += p(h % 12 === 0 ? 12 : h % 12);
        break;
      case 'l':
        out += String(h % 12 === 0 ? 12 : h % 12).padStart(2, ' ');
        break;
      case 'p':
        out += h < 12 ? 'AM' : 'PM';
        break;
      case 'M':
        out += p(mi);
        break;
      case 'S':
        out += p(s);
        break;
      case 'f':
        out += pad(us, 6);
        break;
      case 'z':
        out += dt?.tzinfo ? formatOffset(offsetMicros(dt.tzinfo), '') : '';
        break;
      case 'Z':
        out += dt?.tzinfo ? dt.tzinfo.tzname() : '';
        break;
      case 'j':
        out += p(d.ordinal() - ymdToOrd(d.year, 1, 1) + 1, 3);
        break;
      case 'U':
        out += p(weekOfYear(d, 0));
        break;
      case 'W':
        out += p(weekOfYear(d, 1));
        break;
      case 'c':
        out += strftime('%a %b %e %H:%M:%S %Y', d);
        break;
      case 'x':
        out += strftime('%m/%d/%y', d);
        break;
      case 'X':
        out += strftime('%H:%M:%S', d);
        break;
      case 'D':
        out += strftime('%m/%d/%y', d);
        break;
      case 'F':
        out += strftime('%Y-%m-%d', d);
        break;
      case 'T':
        out += strftime('%H:%M:%S', d);
        break;
      case 'R':
        out += strftime('%H:%M', d);
        break;
      case 'r':
        out += strftime('%I:%M:%S %p', d);
        break;
      case 's':
        out += String(Math.floor(dt ? dt.timestamp() : new PyDateTime(d.year, d.month, d.day).timestamp()));
        break;
      case 'n':
        out += '\n';
        break;
      case 't':
        out += '\t';
        break;
      case '%':
        out += '%';
        break;
      default:
        out += '%' + f;
    }
  }
  return out;
}

function nameAlternation(names: string[]): string {
  return names.filter(Boolean).sort((a, b) => b.length - a.length).join('|');
}

export function strptime(value: string, fmt: string): PyDateTime {
  const groups: string[] = [];
  let re = '';
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c === '%' && i < fmt.length - 1) {
      let f = fmt[++i];
      if (f === '-' && i < fmt.length - 1) f = fmt[++i];
      const g = (name: string, pattern: string) => {
        groups.push(name);
        re += `(${pattern})`;
      };
      switch (f) {
        case 'Y':
          g('Y', '\\d{4}');
          break;
        case 'y':
          g('y', '\\d{2}');
          break;
        case 'm':
          g('m', '1[0-2]|0[1-9]|[1-9]');
          break;
        case 'd':
          g('d', '3[01]|[12]\\d|0[1-9]|[1-9]| [1-9]');
          break;
        case 'e':
          g('d', '3[01]|[12]\\d|0[1-9]|[1-9]| [1-9]');
          break;
        case 'H':
          g('H', '2[0-3]|[0-1]\\d|\\d');
          break;
        case 'I':
          g('I', '1[0-2]|0[1-9]|[1-9]');
          break;
        case 'M':
          g('M', '[0-5]\\d|\\d');
          break;
        case 'S':
          g('S', '6[0-1]|[0-5]\\d|\\d');
          break;
        case 'f':
          g('f', '\\d{1,6}');
          break;
        case 'p':
          g('p', 'AM|PM|am|pm|Am|Pm|aM|pM');
          break;
        case 'b':
        case 'h':
          g('b', nameAlternation(MONTH_ABBR));
          break;
        case 'B':
          g('B', nameAlternation(MONTH_NAMES));
          break;
        case 'a':
          g('a', nameAlternation(DAY_ABBR));
          break;
        case 'A':
          g('A', nameAlternation(DAY_NAMES));
          break;
        case 'w':
          g('w', '[0-6]');
          break;
        case 'j':
          g('j', '36[0-6]|3[0-5]\\d|[12]\\d\\d|0[1-9]\\d|00[1-9]|[1-9]\\d|0[1-9]|[1-9]');
          break;
        case 'z':
          g('z', '[+-]\\d\\d:?[0-5]\\d(?::?[0-5]\\d(?:\\.\\d{1,6})?)?|Z|z');
          break;
        case 'Z':
          g('Z', 'UTC|GMT|utc|gmt|[A-Z]{3,5}');
          break;
        case 'U':
        case 'W':
          g(f, '5[0-3]|[0-4]\\d|\\d');
          break;
        case '%':
          re += '%';
          break;
        default:
          throw valueError(`'${f}' is a bad directive in format '%${f}'`);
      }
    } else if (/\s/.test(c)) {
      re += '\\s+';
      while (i + 1 < fmt.length && /\s/.test(fmt[i + 1])) i++;
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  const m = new RegExp(`^${re}$`, 'i').exec(value);
  if (!m) throw valueError(`time data ${pyRepr(value)} does not match format ${pyRepr(fmt)}`);
  let year = 1900;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let micro = 0;
  let ampm: string | null = null;
  let hour12: number | null = null;
  let yday: number | null = null;
  let tz: PyTimezone | null = null;
  groups.forEach((name, idx) => {
    const v = m[idx + 1].trim();
    switch (name) {
      case 'Y':
        year = parseInt(v, 10);
        break;
      case 'y': {
        const n = parseInt(v, 10);
        year = n <= 68 ? 2000 + n : 1900 + n;
        break;
      }
      case 'm':
        month = parseInt(v, 10);
        break;
      case 'd':
        day = parseInt(v, 10);
        break;
      case 'H':
        hour = parseInt(v, 10);
        break;
      case 'I':
        hour12 = parseInt(v, 10);
        break;
      case 'M':
        minute = parseInt(v, 10);
        break;
      case 'S':
        second = Math.min(parseInt(v, 10), 59);
        break;
      case 'f':
        micro = parseInt(v.padEnd(6, '0'), 10);
        break;
      case 'p':
        ampm = v.toUpperCase();
        break;
      case 'b':
        month = MONTH_ABBR.findIndex((x) => x.toLowerCase() === v.toLowerCase());
        break;
      case 'B':
        month = MONTH_NAMES.findIndex((x) => x.toLowerCase() === v.toLowerCase());
        break;
      case 'j':
        yday = parseInt(v, 10);
        break;
      case 'z': {
        if (v.toUpperCase() === 'Z') tz = UTC;
        else {
          const mm = /^([+-])(\d\d):?(\d\d)(?::?(\d\d)(?:\.(\d{1,6}))?)?$/.exec(v)!;
          const sign = mm[1] === '-' ? -1 : 1;
          const us = ((parseInt(mm[2], 10) * 60 + parseInt(mm[3], 10)) * 60 + parseInt(mm[4] ?? '0', 10)) * US_PER_SEC + parseInt((mm[5] ?? '0').padEnd(6, '0'), 10);
          tz = new PyTimezone(PyTimedelta.fromMicros(sign * us));
        }
        break;
      }
      case 'Z':
        if (/^(utc|gmt)$/i.test(v)) tz = tz ?? null;
        break;
    }
  });
  if (hour12 !== null) {
    hour = hour12 % 12;
    if (ampm === 'PM') hour += 12;
  } else if (ampm === 'PM' && hour < 12) {
    // %p without %I has no effect in CPython
  }
  if (yday !== null && !groups.includes('m') && !groups.includes('d')) {
    const [y2, m2, d2] = ordToYmd(ymdToOrd(year, 1, 1) + yday - 1);
    year = y2;
    month = m2;
    day = d2;
  }
  return new PyDateTime(year, month, day, hour, minute, second, micro, tz);
}

export function fromIsoFormat(value: string, kind: 'date' | 'datetime' | 'time'): PyDate | PyTime {
  const s = value.trim();
  const dateRe = /^(\d{4})-?(\d{2})-?(\d{2})/;
  const parseTime = (t: string): [number, number, number, number, PyTimezone | null] => {
    const m = /^(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2}(?:\.\d{1,6})?)?)?)?$/.exec(t);
    if (!m) throw valueError(`Invalid isoformat string: ${pyRepr(value)}`);
    let tz: PyTimezone | null = null;
    if (m[5]) {
      if (m[5] === 'Z') tz = UTC;
      else {
        const z = /^([+-])(\d{2}):?(\d{2})?:?(\d{2})?/.exec(m[5])!;
        const sign = z[1] === '-' ? -1 : 1;
        const us = ((parseInt(z[2], 10) * 60 + parseInt(z[3] ?? '0', 10)) * 60 + parseInt(z[4] ?? '0', 10)) * US_PER_SEC;
        tz = new PyTimezone(PyTimedelta.fromMicros(sign * us));
      }
    }
    return [parseInt(m[1], 10), parseInt(m[2] ?? '0', 10), parseInt(m[3] ?? '0', 10), parseInt((m[4] ?? '0').slice(0, 6).padEnd(6, '0'), 10), tz];
  };
  if (kind === 'time') {
    const [h, mi, sec, us, tz] = parseTime(s);
    return new PyTime(h, mi, sec, us, tz);
  }
  const dm = dateRe.exec(s);
  if (!dm) throw valueError(`Invalid isoformat string: ${pyRepr(value)}`);
  const y = parseInt(dm[1], 10);
  const mo = parseInt(dm[2], 10);
  const d = parseInt(dm[3], 10);
  const rest = s.slice(dm[0].length);
  if (kind === 'date') {
    if (rest) throw valueError(`Invalid isoformat string: ${pyRepr(value)}`);
    return new PyDate(y, mo, d);
  }
  if (!rest) return new PyDateTime(y, mo, d);
  const [h, mi, sec, us, tz] = parseTime(rest.slice(1));
  return new PyDateTime(y, mo, d, h, mi, sec, us, tz);
}

// ---------------------------------------------------------------------------
// Python-facing classes (callable constructors with static methods)
// ---------------------------------------------------------------------------

function asTz(v: unknown): PyTimezone | null {
  if (v === null || v === undefined) return null;
  if (v instanceof PyTimezone) return v;
  // duck-typed tzinfo: approximate with its utcoffset
  const off = (v as any).utcoffset?.(null);
  if (off instanceof PyTimedelta) return new PyTimezone(off);
  throw typeError('tzinfo argument must be None or of a tzinfo subclass');
}

function makeClass<T>(name: string, ctor: (args: unknown[], kw: Record<string, unknown>) => T, statics: Record<string, unknown>, instanceCheck: (v: unknown) => boolean) {
  const cls = (...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    return ctor(args, kw);
  };
  Object.defineProperty(cls, 'name', { value: name });
  (cls as any)[PY_NAME] = name;
  (cls as any).__name__ = name;
  (cls as any).__instancecheck__ = instanceCheck;
  Object.assign(cls, statics);
  return cls as typeof cls & Record<string, any>;
}

const kwFn = (name: string, params: Array<string | [string, unknown]>, impl: (p: Record<string, any>) => unknown) =>
  named((...raw: unknown[]) => {
    const [args, kw] = splitKwargs(raw);
    return impl(bindParams(name, params, args, kw));
  }, name);

export const timedeltaClass = makeClass('timedelta', (a, k) => PyTimedelta.create(a, k), {
  min: new PyTimedelta(-999999999, 0),
  max: new PyTimedelta(999999999, US_PER_DAY - 1),
  resolution: new PyTimedelta(0, 1),
}, (v) => v instanceof PyTimedelta);

export const dateClass = makeClass(
  'date',
  (a, k) => {
    const p = bindParams('date', ['year', 'month', 'day'], a, k);
    return new PyDate(checkInt(p.year, 'year'), checkInt(p.month, 'month'), checkInt(p.day, 'day'));
  },
  {
    today: named(() => PyDate.today(), 'today'),
    fromordinal: named((n: number) => PyDate.fromOrdinal(n), 'fromordinal'),
    fromisoformat: named((s: string) => fromIsoFormat(s, 'date'), 'fromisoformat'),
    fromtimestamp: named((ts: number) => PyDateTime.fromTimestamp(ts).date(), 'fromtimestamp'),
    fromisocalendar: named((y: number, w: number, d: number) => {
      const jan4 = ymdToOrd(y, 1, 4);
      const week1Monday = jan4 - ((jan4 + 6) % 7);
      return PyDate.fromOrdinal(week1Monday + (w - 1) * 7 + (d - 1));
    }, 'fromisocalendar'),
    min: new PyDate(1, 1, 1),
    max: new PyDate(9999, 12, 31),
    resolution: new PyTimedelta(1, 0),
  },
  (v) => v instanceof PyDate,
);

export const timeClass = makeClass(
  'time',
  (a, k) => {
    const p = bindParams('time', [['hour', 0], ['minute', 0], ['second', 0], ['microsecond', 0], ['tzinfo', null], ['fold', 0]], a, k);
    return new PyTime(checkInt(p.hour, 'hour'), checkInt(p.minute, 'minute'), checkInt(p.second, 'second'), checkInt(p.microsecond, 'microsecond'), asTz(p.tzinfo));
  },
  {
    fromisoformat: named((s: string) => fromIsoFormat(s, 'time'), 'fromisoformat'),
    min: new PyTime(0, 0, 0, 0),
    max: new PyTime(23, 59, 59, 999999),
    resolution: new PyTimedelta(0, 1),
  },
  (v) => v instanceof PyTime,
);

export const datetimeClass = makeClass(
  'datetime',
  (a, k) => {
    const p = bindParams('datetime', ['year', 'month', 'day', ['hour', 0], ['minute', 0], ['second', 0], ['microsecond', 0], ['tzinfo', null], ['fold', 0]], a, k);
    return new PyDateTime(
      checkInt(p.year, 'year'),
      checkInt(p.month, 'month'),
      checkInt(p.day, 'day'),
      checkInt(p.hour, 'hour'),
      checkInt(p.minute, 'minute'),
      checkInt(p.second, 'second'),
      checkInt(p.microsecond, 'microsecond'),
      asTz(p.tzinfo),
    );
  },
  {
    now: kwFn('now', [['tz', null]], (p) => PyDateTime.now(asTz(p.tz))),
    today: named(() => PyDateTime.now(), 'today'),
    utcnow: named(() => PyDateTime.fromEpochMicros(Date.now() * 1000), 'utcnow'),
    fromtimestamp: kwFn('fromtimestamp', ['timestamp', ['tz', null]], (p) => PyDateTime.fromTimestamp(p.timestamp, asTz(p.tz))),
    utcfromtimestamp: named((ts: number) => PyDateTime.fromEpochMicros(roundHalfEven(ts * US_PER_SEC)), 'utcfromtimestamp'),
    strptime: named((s: string, fmt: string) => strptime(s, fmt), 'strptime'),
    fromisoformat: named((s: string) => fromIsoFormat(s, 'datetime'), 'fromisoformat'),
    fromordinal: named((n: number) => PyDateTime.fromParts(n, 0), 'fromordinal'),
    combine: kwFn('combine', ['date', 'time', ['tzinfo', undefined]], (p) => {
      const d = p.date as PyDate;
      const t = p.time as PyTime;
      return new PyDateTime(d.year, d.month, d.day, t.hour, t.minute, t.second, t.microsecond, p.tzinfo === undefined ? t.tzinfo : asTz(p.tzinfo));
    }),
    min: new PyDateTime(1, 1, 1),
    max: new PyDateTime(9999, 12, 31, 23, 59, 59, 999999),
    resolution: new PyTimedelta(0, 1),
  },
  (v) => v instanceof PyDateTime,
);

export const timezoneClass = makeClass(
  'timezone',
  (a, k) => {
    const p = bindParams('timezone', ['offset', ['name', null]], a, k);
    if (!(p.offset instanceof PyTimedelta)) throw typeError('timezone() argument 1 must be datetime.timedelta');
    return new PyTimezone(p.offset, p.name as string | null);
  },
  { utc: UTC, min: new PyTimezone(PyTimedelta.fromMicros(-(US_PER_DAY - 60 * US_PER_SEC))), max: new PyTimezone(PyTimedelta.fromMicros(US_PER_DAY - 60 * US_PER_SEC)) },
  (v) => v instanceof PyTimezone,
);

export const tzinfoClass = makeClass('tzinfo', () => {
  throw typeError('tzinfo is an abstract base class');
}, {}, (v) => v instanceof PyTimezone);

export function createDatetimeModule(): Record<string, unknown> {
  return {
    __name__: 'datetime',
    date: dateClass,
    datetime: datetimeClass,
    time: timeClass,
    timedelta: timedeltaClass,
    timezone: timezoneClass,
    tzinfo: tzinfoClass,
    UTC,
    MINYEAR,
    MAXYEAR,
  };
}
