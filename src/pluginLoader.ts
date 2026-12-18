/**
 * Loading of custom modules referenced by `config.python_import`
 * (port of tablefaker/plugin_loader.py).
 *
 * A spec can be:
 *   - a built-in module name (dateutil, math, calendar, faker_education ...)
 *   - a Python file (`helpers` -> helpers.py next to the YAML, or a path ending in .py);
 *     it is executed by the embedded Python interpreter
 *   - a JavaScript module (`helpers` -> helpers.js/.mjs/.cjs next to the YAML,
 *     a path, or an installed npm package)
 *
 * Functions marked with `tfExpose` (JS) or `@tf_expose()` (Python) are exposed
 * as flat names; every module is also exposed under its bare name.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { COMMUNITY_PROVIDER_MODULES } from './faker/pyFaker.js';
import { createBuiltins, createStdlib, type Stdlib } from './python/builtins.js';
import { Interpreter } from './python/interpreter.js';
import { PY_NAME, PyException, isKwargs, pyfn } from './python/values.js';

export const TF_EXPORTED = '__tf_exported__';
export const TF_EXPORT_NAME = '__tf_export_name__';

export interface TfExposeOptions {
  name?: string | null;
}

/**
 * Mark a function to be exposed to the data expressions.
 *
 *   export const myFn = tfExpose(function myFn() {...});
 *   export const other = tfExpose({ name: 'custom_name' })(function () {...});
 *   export const third = tfExpose(fn, { name: 'custom_name' });
 */
export function tfExpose<F extends Function>(fn: F, options?: TfExposeOptions): F;
export function tfExpose(options?: TfExposeOptions): <F extends Function>(fn: F) => F;
export function tfExpose(fnOrOptions?: unknown, maybeOptions?: TfExposeOptions): unknown {
  const wrap = (name: string | null | undefined) => {
    return <F extends Function>(f: F): F => {
      const obj = f as any;
      obj[TF_EXPORTED] = true;
      obj[TF_EXPORT_NAME] = name || obj[PY_NAME] || f.name;
      return f;
    };
  };
  if (typeof fnOrOptions === 'function') return wrap(maybeOptions?.name)(fnOrOptions);
  const opts = (fnOrOptions ?? {}) as TfExposeOptions;
  return wrap(opts.name);
}
/** Python-style alias */
export const tf_expose = tfExpose;

const PY_TF_EXPOSE = (...args: unknown[]) => {
  const kw = args.length && isKwargs(args[args.length - 1]) ? (args.pop() as Record<string, unknown>) : {};
  if (typeof args[0] === 'function') return tfExpose(args[0] as Function, { name: (kw.name as string) ?? null });
  return tfExpose({ name: (kw.name as string) ?? null });
};
(PY_TF_EXPOSE as any)[PY_NAME] = 'tf_expose';

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Minimal `os`, `sys`, `shutil` stand-ins so plugin files written for Python import cleanly. */
function createOsModules(searchPaths: string[]): Record<string, unknown> {
  const osPath = {
    __name__: 'os.path',
    sep: path.sep,
    abspath: pyfn('abspath', ['p'], (a) => path.resolve(String(a.p))),
    join: (...parts: unknown[]) => path.join(...parts.filter((p) => !isKwargs(p)).map(String)),
    dirname: pyfn('dirname', ['p'], (a) => path.dirname(String(a.p))),
    basename: pyfn('basename', ['p'], (a) => path.basename(String(a.p))),
    exists: pyfn('exists', ['p'], (a) => existsSync(String(a.p))),
    isfile: pyfn('isfile', ['p'], (a) => isFile(String(a.p))),
    isdir: pyfn('isdir', ['p'], (a) => {
      try {
        return statSync(String(a.p)).isDirectory();
      } catch {
        return false;
      }
    }),
    splitext: pyfn('splitext', ['p'], (a) => {
      const ext = path.extname(String(a.p));
      return [String(a.p).slice(0, String(a.p).length - ext.length), ext];
    }),
  };
  return {
    os: { __name__: 'os', path: osPath, sep: path.sep, environ: { ...process.env }, getcwd: () => process.cwd(), getenv: (k: string, d: unknown = null) => process.env[k] ?? d },
    'os.path': osPath,
    sys: { __name__: 'sys', path: searchPaths, maxsize: Number.MAX_SAFE_INTEGER, version: '3.12.0 (tablefaker-js)', platform: process.platform },
    shutil: { __name__: 'shutil' },
  };
}

export interface ModuleResolverOptions {
  stdlib?: Stdlib;
  /** folders searched for `<name>.py` / `<name>.js` (the YAML folder first) */
  searchPaths?: string[];
  print?: (s: string) => void;
}

/**
 * Resolves module names for both the expression environment and Python plugin
 * files. Python files are executed by the embedded interpreter.
 */
export class ModuleResolver {
  readonly stdlib: Stdlib;
  readonly searchPaths: string[];
  readonly builtins: Record<string, unknown>;
  private readonly cache = new Map<string, unknown>();
  private readonly shims: Record<string, unknown>;

  constructor(opts: ModuleResolverOptions = {}) {
    this.stdlib = opts.stdlib ?? createStdlib();
    this.searchPaths = [...(opts.searchPaths ?? []), process.cwd()];
    this.builtins = createBuiltins(opts.print);
    const pluginLoader = { __name__: 'tablefaker.plugin_loader', tf_expose: PY_TF_EXPOSE };
    this.shims = {
      ...createOsModules(this.searchPaths),
      tablefaker: { __name__: 'tablefaker', tf_expose: PY_TF_EXPOSE, plugin_loader: pluginLoader },
      'tablefaker.plugin_loader': pluginLoader,
      ...COMMUNITY_PROVIDER_MODULES,
    };
  }

  /** `import name` semantics used by Python code. */
  importModule = (name: string): unknown => {
    if (this.cache.has(name)) return this.cache.get(name);
    const mod = this.resolve(name, false);
    this.cache.set(name, mod);
    return mod;
  };

  /** Load a plugin spec; user files are always re-executed (like importlib.reload). */
  load(spec: string): unknown {
    const mod = this.resolve(spec, true);
    this.cache.set(moduleNameOf(spec), mod);
    return mod;
  }

  private resolve(spec: string, fresh: boolean): unknown {
    const builtin = this.stdlib.get(spec) ?? this.shims[spec];
    if (builtin !== undefined) return builtin;

    const looksLikePath = /\.(py|m?js|cjs)$/.test(spec) || spec.includes('/') || spec.includes(path.sep) || spec.startsWith('.');
    if (looksLikePath) {
      const candidates = path.isAbsolute(spec) ? [spec] : [path.resolve(spec), ...this.searchPaths.map((p) => path.resolve(p, spec))];
      for (const c of candidates) {
        for (const ext of ['', '.py', '.js', '.mjs', '.cjs']) {
          if (isFile(c + ext)) return this.loadFile(c + ext, fresh);
        }
      }
    } else {
      const rel = spec.replace(/\./g, path.sep);
      for (const dir of this.searchPaths) {
        for (const ext of ['.py', '.js', '.mjs', '.cjs']) {
          const f = path.resolve(dir, rel + ext);
          if (isFile(f)) return this.loadFile(f, fresh);
        }
        const init = path.resolve(dir, rel, '__init__.py');
        if (isFile(init)) return this.loadFile(init, fresh);
      }
      // npm package
      for (const dir of this.searchPaths) {
        try {
          const req = createRequire(path.join(dir, 'noop.js'));
          return req(spec);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw e;
        }
      }
    }
    throw new PyException('ModuleNotFoundError', `No module named '${spec}'`);
  }

  private loadFile(file: string, fresh: boolean): unknown {
    if (file.endsWith('.py')) return this.loadPythonFile(file);
    const req = createRequire(file);
    if (fresh) {
      try {
        delete req.cache[req.resolve(file)];
      } catch {
        /* ESM modules are not in require.cache */
      }
    }
    return req(file);
  }

  /** Execute a Python source file and return a live module object. */
  loadPythonFile(file: string): unknown {
    const name = path.basename(file, '.py') === '__init__' ? path.basename(path.dirname(file)) : path.basename(file, '.py');
    const globals = new Map<string, unknown>([
      ['__name__', name],
      ['__file__', file],
    ]);
    const interp = new Interpreter({ builtins: this.builtins, importModule: this.importModule, globals });
    const module = new Proxy({} as Record<string, unknown>, {
      get: (_t, p) => (typeof p === 'string' ? globals.get(p) : undefined),
      set: (_t, p, v) => {
        if (typeof p === 'string') globals.set(p, v);
        return true;
      },
      has: (_t, p) => typeof p === 'string' && globals.has(p),
      ownKeys: () => [...globals.keys()],
      getOwnPropertyDescriptor: (_t, p) =>
        typeof p === 'string' && globals.has(p) ? { configurable: true, enumerable: true, writable: true, value: globals.get(p) } : undefined,
    });
    this.cache.set(name, module);
    interp.exec(readFileSync(file, 'utf-8'));
    return module;
  }
}

function moduleNameOf(spec: string): string {
  const base = path.basename(spec).replace(/\.(py|m?js|cjs)$/, '');
  return base.split('.').pop() || base;
}

export class PluginManager {
  readonly modules: Array<{ name: string; module: unknown }> = [];
  readonly exports: Record<string, Function> = {};

  constructor(moduleSpecs: string[] | null | undefined, resolver: ModuleResolver) {
    for (const spec of moduleSpecs ?? []) {
      try {
        const m = resolver.load(spec);
        const name = moduleExportName(spec, m);
        this.modules.push({ name, module: m });
        for (const obj of exportedValues(m)) {
          if (typeof obj === 'function' && (obj as any)[TF_EXPORTED]) this.exports[(obj as any)[TF_EXPORT_NAME]] = obj;
        }
      } catch (e) {
        process.emitWarning(`Failed to load plugin '${spec}': ${(e as Error).message}`);
      }
    }
  }

  /** Base locals + module aliases + exposed functions + get_table. */
  makeEvalLocals(baseLocals: Record<string, unknown>, getTable: (name: string) => unknown): Record<string, unknown> {
    const env: Record<string, unknown> = { ...baseLocals };
    for (const { name, module } of this.modules) env[name] = module;
    Object.assign(env, this.exports);
    env.get_table = getTable;
    return env;
  }
}

function moduleExportName(spec: string, m: unknown): string {
  const n = (m as any)?.__name__;
  if (typeof n === 'string' && n) return n.split('.').pop()!;
  return moduleNameOf(spec);
}

function exportedValues(m: unknown): unknown[] {
  if (m === null || (typeof m !== 'object' && typeof m !== 'function')) return [];
  const out: unknown[] = [];
  for (const k of Object.keys(m as object)) out.push((m as any)[k]);
  const def = (m as any).default;
  if (def && typeof def === 'object') for (const k of Object.keys(def)) out.push(def[k]);
  return out;
}
