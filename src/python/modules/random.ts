/**
 * Port of CPython's `random` module (Mersenne Twister MT19937 plus the
 * distribution algorithms from Lib/random.py). With the same seed it returns
 * the same values as Python.
 */
import { createHash, randomBytes } from 'node:crypto';
import { PyDict, PyException, PyRange, bindParams, isTuple, iterate, makeTuple, pyfn, pyLen, splitKwargs, toList, typeError, valueError } from '../values.js';
import { callValue } from '../runtime.js';

const N = 624;
const M = 397;

export class MersenneTwister {
  private mt = new Uint32Array(N);
  private mti = N + 1;

  initGenrand(s: number): void {
    const mt = this.mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      // 1812433253 * prev + i, computed in 32-bit
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
    this.mti = N;
  }

  initByArray(key: number[]): void {
    const mt = this.mt;
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    const keyLength = key.length;
    let k = N > keyLength ? N : keyLength;
    for (; k; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1664525)) + key[j] + j) >>> 0;
      i++;
      j++;
      if (i >= N) {
        mt[0] = mt[N - 1];
        i = 1;
      }
      if (j >= keyLength) j = 0;
    }
    for (k = N - 1; k; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) {
        mt[0] = mt[N - 1];
        i = 1;
      }
    }
    mt[0] = 0x80000000;
    this.mti = N;
  }

  genrandUint32(): number {
    const mt = this.mt;
    let y: number;
    if (this.mti >= N) {
      if (this.mti === N + 1) this.initGenrand(5489);
      let kk = 0;
      for (; kk < N - M; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + M] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      for (; kk < N - 1; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[kk + 1] & 0x7fffffff);
        mt[kk] = mt[kk + (M - N)] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      y = (mt[N - 1] & 0x80000000) | (mt[0] & 0x7fffffff);
      mt[N - 1] = mt[M - 1] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      this.mti = 0;
    }
    y = mt[this.mti++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  getState(): [number[], number] {
    return [[...this.mt], this.mti];
  }
  setState(state: [number[], number]): void {
    this.mt = Uint32Array.from(state[0]);
    this.mti = state[1];
  }
}

function bigintToKey(n: bigint): number[] {
  if (n < 0n) n = -n;
  const key: number[] = [];
  while (n > 0n) {
    key.push(Number(n & 0xffffffffn));
    n >>= 32n;
  }
  return key.length ? key : [0];
}

const LOG4 = Math.log(4.0);
const SG_MAGICCONST = 1.0 + Math.log(4.5);
const NV_MAGICCONST = (4 * Math.exp(-0.5)) / Math.sqrt(2.0);
const TWOPI = 2.0 * Math.PI;
const BPF = 53;
const RECIP_BPF = 2 ** -BPF;

function bitLength(n: number): number {
  if (n <= 0) return 0;
  if (n < 2 ** 32) return 32 - Math.clz32(n);
  return Math.trunc(n).toString(2).length;
}

function seqItems(seq: unknown): unknown[] {
  if (typeof seq === 'string') return [...seq];
  if (seq instanceof PyRange) return seq.toArray();
  if (Array.isArray(seq)) return seq;
  if (seq instanceof PyDict) return seq.keys();
  return toList(seq);
}

/** Python `random.Random`. Methods accept Python-style args (kwargs object last). */
export class PyRandom {
  readonly __class_name__ = 'Random';
  private mt = new MersenneTwister();
  private gaussNext: number | null = null;

  constructor(seed?: unknown) {
    this.seed(seed === undefined ? null : seed);
  }

  seed = (...raw: unknown[]): null => {
    const [args, kw] = splitKwargs(raw);
    const a = bindParams('seed', [['a', null], ['version', 2]], args, kw).a;
    this.gaussNext = null;
    if (a === null || a === undefined) {
      const bytes = randomBytes(32);
      const key: number[] = [];
      for (let i = 0; i < 32; i += 4) key.push(bytes.readUInt32LE(i));
      this.mt.initByArray(key);
      return null;
    }
    let n: bigint;
    if (typeof a === 'boolean') n = a ? 1n : 0n;
    else if (typeof a === 'bigint') n = a;
    else if (typeof a === 'number') {
      if (Number.isInteger(a)) n = BigInt(a);
      else {
        // CPython hashes floats; approximate with the bit pattern
        const dv = new DataView(new ArrayBuffer(8));
        dv.setFloat64(0, a);
        n = dv.getBigUint64(0);
      }
    } else if (typeof a === 'string' || a instanceof Uint8Array) {
      const bytes = typeof a === 'string' ? Buffer.from(a, 'utf8') : Buffer.from(a);
      const digest = createHash('sha512').update(bytes).digest();
      n = BigInt('0x' + Buffer.concat([bytes, digest]).toString('hex'));
    } else throw typeError('The only supported seed types are: None, int, float, str, bytes, and bytearray.');
    this.mt.initByArray(bigintToKey(n));
    return null;
  };

  /** random() -> float in [0, 1) */
  random = (): number => {
    const a = this.mt.genrandUint32() >>> 5;
    const b = this.mt.genrandUint32() >>> 6;
    return (a * 67108864.0 + b) * (1.0 / 9007199254740992.0);
  };

  getrandbits = (k: number): number | bigint => {
    if (k < 0) throw valueError('number of bits must be non-negative');
    if (k <= 32) return this.mt.genrandUint32() >>> (32 - k);
    // little-endian 32-bit words
    let result = 0n;
    let shift = 0n;
    let remaining = k;
    while (remaining > 0) {
      let r = this.mt.genrandUint32();
      if (remaining < 32) r >>>= 32 - remaining;
      result |= BigInt(r) << shift;
      shift += 32n;
      remaining -= 32;
    }
    return k <= 53 ? Number(result) : result;
  };

  private randbelow(n: number): number {
    if (n <= 0) throw valueError('empty range for randrange()');
    const k = bitLength(n);
    if (k <= 32) {
      let r = this.mt.genrandUint32() >>> (32 - k);
      while (r >= n) r = this.mt.genrandUint32() >>> (32 - k);
      return r;
    }
    let r = Number(this.getrandbits(k));
    while (r >= n) r = Number(this.getrandbits(k));
    return r;
  }

  randrange = pyfn('randrange', ['start', ['stop', null], ['step', 1]], ({ start, stop, step }): number => {
    const istart = toInt(start, 'randrange');
    if (stop === null) {
      if (istart > 0) return this.randbelow(istart);
      throw valueError('empty range for randrange()');
    }
    const istop = toInt(stop, 'randrange');
    const width = istop - istart;
    const istep = toInt(step, 'randrange');
    if (istep === 1) {
      if (width > 0) return istart + this.randbelow(width);
      throw valueError(`empty range in randrange(${istart}, ${istop})`);
    }
    let n: number;
    if (istep > 0) n = Math.floor((width + istep - 1) / istep);
    else if (istep < 0) n = Math.floor((width + istep + 1) / istep);
    else throw valueError('zero step for randrange()');
    if (n <= 0) throw valueError('empty range for randrange()');
    return istart + istep * this.randbelow(n);
  });

  randint = pyfn('randint', ['a', 'b'], ({ a, b }): number => this.randrange(a, b + 1));

  choice = pyfn('choice', ['seq'], ({ seq }): unknown => {
    const items = seqItems(seq);
    if (!items.length) throw new PyException('IndexError', 'Cannot choose from an empty sequence');
    return items[this.randbelow(items.length)];
  });

  shuffle = pyfn('shuffle', ['x'], ({ x }): null => {
    const arr = x as unknown[];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.randbelow(i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return null;
  });

  sample = pyfn('sample', ['population', 'k', ['counts', null]], ({ population, k, counts }): unknown[] => {
    let pop = seqItems(population);
    if (population instanceof Set || population instanceof PyDict) throw typeError('Population must be a sequence.');
    if (counts !== null) {
      const cs = toList(counts) as number[];
      const expanded: unknown[] = [];
      pop.forEach((v, i) => {
        for (let c = 0; c < cs[i]; c++) expanded.push(v);
      });
      pop = expanded;
    }
    const n = pop.length;
    if (k < 0 || k > n) throw valueError('Sample larger than population or is negative');
    const result: unknown[] = new Array(k);
    let setsize = 21;
    if (k > 5) setsize += 4 ** Math.ceil(Math.log(k * 3) / LOG4);
    if (n <= setsize) {
      const pool = [...pop];
      for (let i = 0; i < k; i++) {
        const j = this.randbelow(n - i);
        result[i] = pool[j];
        pool[j] = pool[n - i - 1];
      }
    } else {
      const selected = new Set<number>();
      for (let i = 0; i < k; i++) {
        let j = this.randbelow(n);
        while (selected.has(j)) j = this.randbelow(n);
        selected.add(j);
        result[i] = pop[j];
      }
    }
    return result;
  });

  choices = pyfn('choices', ['population', ['weights', null], ['cum_weights', null], ['k', 1]], ({ population, weights, cum_weights, k }): unknown[] => {
    const pop = seqItems(population);
    const n = pop.length;
    if (cum_weights === null) {
      if (weights === null) {
        const out: unknown[] = [];
        for (let i = 0; i < k; i++) out.push(pop[Math.floor(this.random() * n)]);
        return out;
      }
      const ws = toList(weights) as number[];
      cum_weights = [];
      let acc = 0;
      for (const w of ws) {
        acc += w;
        (cum_weights as number[]).push(acc);
      }
    } else if (weights !== null) throw typeError('Cannot specify both weights and cumulative weights');
    const cw = toList(cum_weights) as number[];
    if (cw.length !== n) throw valueError('The number of weights does not match the population');
    const total = cw[cw.length - 1];
    if (total <= 0) throw valueError('Total of weights must be greater than zero');
    const hi = n - 1;
    const out: unknown[] = [];
    for (let i = 0; i < k; i++) {
      const x = this.random() * total;
      // bisect_right(cw, x, 0, hi)
      let lo = 0;
      let h = hi;
      while (lo < h) {
        const mid = (lo + h) >> 1;
        if (x < cw[mid]) h = mid;
        else lo = mid + 1;
      }
      out.push(pop[lo]);
    }
    return out;
  });

  uniform = pyfn('uniform', ['a', 'b'], ({ a, b }): number => a + (b - a) * this.random());

  triangular = pyfn('triangular', [['low', 0.0], ['high', 1.0], ['mode', null]], ({ low, high, mode }): number => {
    let u = this.random();
    let c: number;
    try {
      c = mode === null ? 0.5 : (mode - low) / (high - low);
    } catch {
      return low;
    }
    if (!Number.isFinite(c)) return low;
    if (u > c) {
      u = 1.0 - u;
      c = 1.0 - c;
      [low, high] = [high, low];
    }
    return low + (high - low) * Math.sqrt(u * c);
  });

  normalvariate = pyfn('normalvariate', [['mu', 0.0], ['sigma', 1.0]], ({ mu, sigma }): number => {
    let z: number;
    for (;;) {
      const u1 = this.random();
      const u2 = 1.0 - this.random();
      z = (NV_MAGICCONST * (u1 - 0.5)) / u2;
      const zz = (z * z) / 4.0;
      if (zz <= -Math.log(u2)) break;
    }
    return mu + z * sigma;
  });

  gauss = pyfn('gauss', [['mu', 0.0], ['sigma', 1.0]], ({ mu, sigma }): number => {
    let z = this.gaussNext;
    this.gaussNext = null;
    if (z === null) {
      const x2pi = this.random() * TWOPI;
      const g2rad = Math.sqrt(-2.0 * Math.log(1.0 - this.random()));
      z = Math.cos(x2pi) * g2rad;
      this.gaussNext = Math.sin(x2pi) * g2rad;
    }
    return mu + z * sigma;
  });

  lognormvariate = pyfn('lognormvariate', ['mu', 'sigma'], ({ mu, sigma }): number => Math.exp(this.normalvariate(mu, sigma)));

  expovariate = pyfn('expovariate', [['lambd', 1.0]], ({ lambd }): number => -Math.log(1.0 - this.random()) / lambd);

  vonmisesvariate = pyfn('vonmisesvariate', ['mu', 'kappa'], ({ mu, kappa }): number => {
    const random = this.random;
    if (kappa <= 1e-6) return TWOPI * random();
    const s = 0.5 / kappa;
    const r = s + Math.sqrt(1.0 + s * s);
    let z: number;
    for (;;) {
      const u1 = random();
      z = Math.cos(Math.PI * u1);
      const d = z / (r + z);
      const u2 = random();
      if (u2 < 1.0 - d * d || u2 <= (1.0 - d) * Math.exp(d)) break;
    }
    const q = 1.0 / r;
    const f = (q + z) / (1.0 + q * z);
    const u3 = random();
    return u3 > 0.5 ? (mu + Math.acos(f)) % TWOPI : (mu - Math.acos(f)) % TWOPI;
  });

  gammavariate = pyfn('gammavariate', ['alpha', 'beta'], ({ alpha, beta }): number => {
    if (alpha <= 0.0 || beta <= 0.0) throw valueError('gammavariate: alpha and beta must be > 0.0');
    const random = this.random;
    if (alpha > 1.0) {
      const ainv = Math.sqrt(2.0 * alpha - 1.0);
      const bbb = alpha - LOG4;
      const ccc = alpha + ainv;
      for (;;) {
        const u1 = random();
        if (!(1e-7 < u1 && u1 < 0.9999999)) continue;
        const u2 = 1.0 - random();
        const v = Math.log(u1 / (1.0 - u1)) / ainv;
        const x = alpha * Math.exp(v);
        const z = u1 * u1 * u2;
        const r = bbb + ccc * v - x;
        if (r + SG_MAGICCONST - 4.5 * z >= 0.0 || r >= Math.log(z)) return x * beta;
      }
    } else if (alpha === 1.0) {
      return -Math.log(1.0 - random()) * beta;
    } else {
      let x: number;
      for (;;) {
        const u = random();
        const b = (Math.E + alpha) / Math.E;
        const p = b * u;
        if (p <= 1.0) x = p ** (1.0 / alpha);
        else x = -Math.log((b - p) / alpha);
        const u1 = random();
        if (p > 1.0) {
          if (u1 <= x ** (alpha - 1.0)) break;
        } else if (u1 <= Math.exp(-x)) break;
      }
      return x * beta;
    }
  });

  betavariate = pyfn('betavariate', ['alpha', 'beta'], ({ alpha, beta }): number => {
    const y = this.gammavariate(alpha, 1.0);
    if (y) return y / (y + this.gammavariate(beta, 1.0));
    return 0.0;
  });

  paretovariate = pyfn('paretovariate', ['alpha'], ({ alpha }): number => {
    const u = 1.0 - this.random();
    return u ** (-1.0 / alpha);
  });

  weibullvariate = pyfn('weibullvariate', ['alpha', 'beta'], ({ alpha, beta }): number => {
    const u = 1.0 - this.random();
    return alpha * (-Math.log(u)) ** (1.0 / beta);
  });

  binomialvariate = pyfn('binomialvariate', [['n', 1], ['p', 0.5]], ({ n, p }): number => {
    if (n < 0) throw valueError('n must be non-negative');
    if (p <= 0.0 || p >= 1.0) {
      if (p === 0.0) return 0;
      if (p === 1.0) return n;
      throw valueError('p must be in the range 0.0 <= p <= 1.0');
    }
    let x = 0;
    for (let i = 0; i < n; i++) if (this.random() < p) x++;
    return x;
  });

  randbytes = pyfn('randbytes', ['n'], ({ n }): Uint8Array => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 4) {
      const w = this.mt.genrandUint32();
      for (let b = 0; b < 4 && i + b < n; b++) out[i + b] = (w >>> (8 * b)) & 0xff;
    }
    return out;
  });

  getstate = (): unknown => makeTuple([3, makeTuple([...this.mt.getState()[0], this.mt.getState()[1]]), this.gaussNext]);

  setstate = (state: unknown): null => {
    const s = state as unknown[];
    const inner = [...(s[1] as number[])];
    const mti = inner.pop()!;
    this.mt.setState([inner, mti]);
    this.gaussNext = (s[2] as number | null) ?? null;
    return null;
  };
}

function toInt(v: unknown, fn: string): number {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v !== 'number' || !Number.isInteger(v)) throw typeError(`'${typeof v === 'number' ? 'float' : typeof v}' object cannot be interpreted as an integer (${fn})`);
  return v;
}

/** The module-level `random` object (a shared PyRandom with module helpers). */
export function createRandomModule(): PyRandom & Record<string, unknown> {
  const inst = new PyRandom() as PyRandom & Record<string, unknown>;
  const RandomCls = pyfn('Random', [['x', null]], ({ x }) => new PyRandom(x));
  inst.Random = RandomCls;
  inst.SystemRandom = pyfn('SystemRandom', [['x', null]], () => new PyRandom(null));
  return inst;
}

export { isTuple, iterate, pyLen, callValue };
