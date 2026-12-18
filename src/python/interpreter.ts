/**
 * Compiles the Python AST into JavaScript closures and runs them.
 */
import { formatValue } from './format.js';
import { dedent } from './lexer.js';
import { Arg, Comprehension, Expr, Param, Stmt, parseExpression, parseModule } from './parser.js';
import { SliceObj, binaryOp, callValue, compareOp, delItem, getAttr, getItem, setAttr, setItem, unaryOp } from './runtime.js';
import {
  PY_NAME,
  PyDict,
  PyException,
  PySet,
  isKwargs,
  iterate,
  makeTuple,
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
// Scopes
// ---------------------------------------------------------------------------

export class Scope {
  readonly vars: Map<string, unknown>;
  globalNames?: Set<string>;
  nonlocalNames?: Set<string>;
  ret: unknown = null;
  constructor(
    readonly parent: Scope | null,
    readonly interp: Interpreter,
    vars?: Map<string, unknown>,
  ) {
    this.vars = vars ?? new Map();
  }
  get globals(): Scope {
    return this.interp.globals;
  }
  lookup(name: string): unknown {
    let s: Scope | null = this;
    while (s) {
      const v = s.vars.get(name);
      if (v !== undefined || s.vars.has(name)) return v;
      s = s.parent;
    }
    const b = this.interp.builtins;
    if (name in b) return b[name];
    throw new PyException('NameError', `name '${name}' is not defined`);
  }
  assign(name: string, value: unknown): void {
    if (this.globalNames?.has(name)) this.globals.vars.set(name, value);
    else if (this.nonlocalNames?.has(name)) {
      let s = this.parent;
      while (s && !s.vars.has(name)) s = s.parent;
      (s ?? this.globals).vars.set(name, value);
    } else this.vars.set(name, value);
  }
  remove(name: string): void {
    if (!this.vars.delete(name)) throw new PyException('NameError', `name '${name}' is not defined`);
  }
}

type ExprFn = (s: Scope) => unknown;
type StmtFn = (s: Scope) => number;

const NORMAL = 0;
const BREAK = 1;
const CONTINUE = 2;
const RETURN = 3;

export interface InterpreterOptions {
  /** Builtin names available everywhere (len, range, print...). */
  builtins: Record<string, unknown>;
  /** Resolves `import x` / `from x import y`. */
  importModule: (name: string) => unknown;
  /** Global variables. */
  globals?: Map<string, unknown>;
}

export class Interpreter {
  readonly builtins: Record<string, unknown>;
  readonly globals: Scope;
  private readonly importModule: (name: string) => unknown;

  constructor(opts: InterpreterOptions) {
    this.builtins = opts.builtins;
    this.importModule = opts.importModule;
    this.globals = new Scope(null, this, opts.globals);
  }

  /** Compile an expression; returns a function evaluating it in the global scope. */
  compileExpression(source: string): () => unknown {
    const fn = this.expr(parseExpression(source));
    return () => fn(this.globals);
  }

  /** Compile a block of statements as the body of a function with no parameters. */
  compileFunctionBody(source: string, name = '<lambda>'): () => unknown {
    const body = this.block(parseModule(dedent(source)));
    return () => {
      const scope = new Scope(this.globals, this);
      scope.ret = null;
      body(scope);
      return scope.ret;
    };
  }

  /** Execute statements at module level (in the global scope). */
  exec(source: string): void {
    const body = this.block(parseModule(dedent(source)));
    body(this.globals);
  }

  /** Evaluate an expression once. */
  eval(source: string): unknown {
    return this.compileExpression(source)();
  }

  // ----- statements -------------------------------------------------------

  private block(stmts: Stmt[]): StmtFn {
    const fns = stmts.map((s) => this.stmt(s));
    if (fns.length === 1) return fns[0];
    return (s) => {
      for (let i = 0; i < fns.length; i++) {
        const r = fns[i](s);
        if (r !== NORMAL) return r;
      }
      return NORMAL;
    };
  }

  private stmt(st: Stmt): StmtFn {
    switch (st.k) {
      case 'Expr': {
        const e = this.expr(st.value);
        return (s) => {
          e(s);
          return NORMAL;
        };
      }
      case 'Assign': {
        const value = this.expr(st.value);
        const targets = st.targets.map((t) => this.assigner(t));
        if (targets.length === 1) {
          const t = targets[0];
          return (s) => {
            t(s, value(s));
            return NORMAL;
          };
        }
        return (s) => {
          const v = value(s);
          for (const t of targets) t(s, v);
          return NORMAL;
        };
      }
      case 'AugAssign': {
        const value = this.expr(st.value);
        const op = st.op;
        const t = st.target;
        if (t.k === 'Name') {
          const id = t.id;
          return (s) => {
            const cur = s.lookup(id);
            s.assign(id, inplaceOp(op, cur, value(s)));
            return NORMAL;
          };
        }
        if (t.k === 'Attribute') {
          const obj = this.expr(t.value);
          return (s) => {
            const o = obj(s);
            setAttr(o, t.attr, inplaceOp(op, getAttr(o, t.attr), value(s)));
            return NORMAL;
          };
        }
        if (t.k === 'Subscript') {
          const obj = this.expr(t.value);
          const key = this.expr(t.slice);
          return (s) => {
            const o = obj(s);
            const k = key(s);
            setItem(o, k, inplaceOp(op, getItem(o, k), value(s)));
            return NORMAL;
          };
        }
        throw new PyException('SyntaxError', 'illegal expression for augmented assignment');
      }
      case 'Return': {
        const value = st.value ? this.expr(st.value) : null;
        return (s) => {
          s.ret = value ? value(s) : null;
          return RETURN;
        };
      }
      case 'If': {
        const test = this.expr(st.test);
        const body = this.block(st.body);
        const orelse = st.orelse.length ? this.block(st.orelse) : null;
        return (s) => {
          if (truthy(test(s))) return body(s);
          return orelse ? orelse(s) : NORMAL;
        };
      }
      case 'While': {
        const test = this.expr(st.test);
        const body = this.block(st.body);
        const orelse = st.orelse.length ? this.block(st.orelse) : null;
        return (s) => {
          let guard = 0;
          while (truthy(test(s))) {
            if (++guard > 1e8) throw new PyException('RuntimeError', 'while loop iteration limit exceeded');
            const r = body(s);
            if (r === BREAK) return NORMAL;
            if (r === RETURN) return r;
          }
          return orelse ? orelse(s) : NORMAL;
        };
      }
      case 'For': {
        const iter = this.expr(st.iter);
        const target = this.assigner(st.target);
        const body = this.block(st.body);
        const orelse = st.orelse.length ? this.block(st.orelse) : null;
        return (s) => {
          for (const item of iterate(iter(s))) {
            target(s, item);
            const r = body(s);
            if (r === BREAK) return NORMAL;
            if (r === RETURN) return r;
          }
          return orelse ? orelse(s) : NORMAL;
        };
      }
      case 'FunctionDef': {
        const make = this.functionMaker(st.name, st.params, this.block(st.body), false);
        const name = st.name;
        const decos = (st.decorators ?? []).map((d) => this.expr(d));
        return (s) => {
          let fn = make(s);
          for (let i = decos.length - 1; i >= 0; i--) fn = callValue(decos[i](s), [fn]) as any;
          s.assign(name, fn);
          return NORMAL;
        };
      }
      case 'Pass':
        return () => NORMAL;
      case 'Break':
        return () => BREAK;
      case 'Continue':
        return () => CONTINUE;
      case 'Import': {
        const names = st.names;
        return (s) => {
          for (const { name, asname } of names) {
            const mod = this.importModule(name);
            if (asname) s.assign(asname, mod);
            else {
              // `import a.b` binds `a`
              const top = name.split('.')[0];
              s.assign(top, top === name ? mod : this.importModule(top));
            }
          }
          return NORMAL;
        };
      }
      case 'ImportFrom': {
        const { module, names } = st;
        return (s) => {
          const mod = this.importModule(module);
          for (const { name, asname } of names) {
            if (name === '*') {
              for (const k of Object.keys(mod as object)) if (!k.startsWith('_')) s.assign(k, (mod as any)[k]);
              continue;
            }
            let v: unknown;
            try {
              v = getAttr(mod, name);
            } catch {
              try {
                v = this.importModule(`${module}.${name}`);
              } catch {
                throw new PyException('ImportError', `cannot import name '${name}' from '${module}'`);
              }
            }
            s.assign(asname ?? name, v);
          }
          return NORMAL;
        };
      }
      case 'Global':
      case 'Nonlocal': {
        const names = st.names;
        const key = st.k === 'Global' ? 'globalNames' : 'nonlocalNames';
        return (s) => {
          s[key] ??= new Set();
          for (const n of names) s[key]!.add(n);
          return NORMAL;
        };
      }
      case 'Delete': {
        const dels = st.targets.map((t) => this.deleter(t));
        return (s) => {
          for (const d of dels) d(s);
          return NORMAL;
        };
      }
      case 'Assert': {
        const test = this.expr(st.test);
        const msg = st.msg ? this.expr(st.msg) : null;
        return (s) => {
          if (!truthy(test(s))) throw new PyException('AssertionError', msg ? pyStr(msg(s)) : '');
          return NORMAL;
        };
      }
      case 'Raise': {
        const exc = st.exc ? this.expr(st.exc) : null;
        return (s) => {
          if (!exc) {
            const cur = s.lookup('__current_exception__');
            throw cur ?? new PyException('RuntimeError', 'No active exception to reraise');
          }
          let e = exc(s);
          if (typeof e === 'function' && (e as any).__exc_name__) e = callValue(e, []);
          if (e instanceof Error) throw e;
          throw typeError('exceptions must derive from BaseException');
        };
      }
      case 'Try': {
        const body = this.block(st.body);
        const handlers = st.handlers.map((h) => ({
          type: h.type ? this.expr(h.type) : null,
          name: h.name,
          body: this.block(h.body),
        }));
        const orelse = st.orelse.length ? this.block(st.orelse) : null;
        const finalbody = st.finalbody.length ? this.block(st.finalbody) : null;
        return (s) => {
          let result = NORMAL;
          try {
            result = body(s);
            if (result === NORMAL && orelse) result = orelse(s);
          } catch (err) {
            const pe = toPyException(err);
            let handled = false;
            for (const h of handlers) {
              if (h.type && !excMatches(pe, h.type(s))) continue;
              if (h.name) s.assign(h.name, pe);
              const prev = s.vars.get('__current_exception__');
              s.vars.set('__current_exception__', pe);
              try {
                result = h.body(s);
              } finally {
                s.vars.set('__current_exception__', prev);
              }
              handled = true;
              break;
            }
            if (!handled) {
              if (finalbody) {
                const r = finalbody(s);
                if (r !== NORMAL) return r;
              }
              throw err;
            }
          }
          if (finalbody) {
            const r = finalbody(s);
            if (r !== NORMAL) return r;
          }
          return result;
        };
      }
      case 'With': {
        const items = st.items.map((it) => ({ expr: this.expr(it.expr), target: it.target ? this.assigner(it.target) : null }));
        const body = this.block(st.body);
        return (s) => {
          const managers = items.map((it) => {
            const m = it.expr(s) as any;
            const v = m && typeof m.__enter__ === 'function' ? m.__enter__() : m;
            if (it.target) it.target(s, v);
            return m;
          });
          try {
            return body(s);
          } finally {
            for (const m of managers.reverse()) if (m && typeof m.__exit__ === 'function') m.__exit__(null, null, null);
          }
        };
      }
    }
  }

  private functionMaker(name: string, params: Param[], body: StmtFn | ExprFn, isLambda: boolean): (s: Scope) => Function {
    const defaults = params.map((p) => (p.default ? this.expr(p.default) : null));
    const interp = this;
    return (defScope: Scope) => {
      const defVals = defaults.map((d) => (d ? d(defScope) : undefined));
      const closure = defScope === interp.globals ? interp.globals : defScope;
      const fn = function (...raw: unknown[]) {
        const [args, kwargs] = splitKwargs(raw);
        const local = new Scope(closure, interp);
        bindArguments(name, params, defVals, args, kwargs, local);
        if (isLambda) return (body as ExprFn)(local);
        local.ret = null;
        (body as StmtFn)(local);
        return local.ret;
      };
      Object.defineProperty(fn, 'name', { value: name });
      (fn as any)[PY_NAME] = name;
      return fn;
    };
  }

  // ----- assignment -------------------------------------------------------

  private assigner(t: Expr): (s: Scope, v: unknown) => void {
    switch (t.k) {
      case 'Name': {
        const id = t.id;
        return (s, v) => s.assign(id, v);
      }
      case 'Attribute': {
        const obj = this.expr(t.value);
        const attr = t.attr;
        return (s, v) => setAttr(obj(s), attr, v);
      }
      case 'Subscript': {
        const obj = this.expr(t.value);
        const key = this.expr(t.slice);
        return (s, v) => setItem(obj(s), key(s), v);
      }
      case 'Tuple':
      case 'List': {
        const starIdx = t.elts.findIndex((e) => e.k === 'Starred');
        const subs = t.elts.map((e) => this.assigner(e.k === 'Starred' ? e.value : e));
        return (s, v) => {
          const items = toList(v);
          if (starIdx < 0) {
            if (items.length !== subs.length) {
              throw valueError(items.length > subs.length ? `too many values to unpack (expected ${subs.length})` : `not enough values to unpack (expected ${subs.length}, got ${items.length})`);
            }
            subs.forEach((a, i) => a(s, items[i]));
            return;
          }
          const after = subs.length - starIdx - 1;
          if (items.length < subs.length - 1) throw valueError(`not enough values to unpack (expected at least ${subs.length - 1}, got ${items.length})`);
          for (let i = 0; i < starIdx; i++) subs[i](s, items[i]);
          subs[starIdx](s, items.slice(starIdx, items.length - after));
          for (let i = 0; i < after; i++) subs[starIdx + 1 + i](s, items[items.length - after + i]);
        };
      }
      case 'Starred':
        return this.assigner(t.value);
    }
    throw new PyException('SyntaxError', 'cannot assign to expression');
  }

  private deleter(t: Expr): (s: Scope) => void {
    switch (t.k) {
      case 'Name': {
        const id = t.id;
        return (s) => s.remove(id);
      }
      case 'Subscript': {
        const obj = this.expr(t.value);
        const key = this.expr(t.slice);
        return (s) => delItem(obj(s), key(s));
      }
      case 'Attribute': {
        const obj = this.expr(t.value);
        return (s) => {
          delete (obj(s) as any)[t.attr];
        };
      }
      case 'Tuple':
      case 'List': {
        const subs = t.elts.map((e) => this.deleter(e));
        return (s) => subs.forEach((d) => d(s));
      }
    }
    throw new PyException('SyntaxError', 'cannot delete expression');
  }

  // ----- expressions ------------------------------------------------------

  private expr(e: Expr): ExprFn {
    switch (e.k) {
      case 'Const': {
        const v = e.value;
        return () => v;
      }
      case 'Name': {
        const id = e.id;
        return (s) => s.lookup(id);
      }
      case 'FString': {
        const parts = e.parts.map((p) =>
          typeof p === 'string' ? p : { expr: this.expr(p.expr), conv: p.conv, spec: p.spec ? this.expr(p.spec) : null },
        );
        return (s) => {
          let out = '';
          for (const p of parts) {
            if (typeof p === 'string') {
              out += p;
              continue;
            }
            let v = p.expr(s);
            if (p.conv === 'r' || p.conv === 'a') v = pyRepr(v);
            else if (p.conv === 's') v = pyStr(v);
            out += formatValue(v, p.spec ? pyStr(p.spec(s)) : '');
          }
          return out;
        };
      }
      case 'BinOp': {
        const l = this.expr(e.left);
        const r = this.expr(e.right);
        const op = e.op;
        if (op === '+') {
          return (s) => {
            const a = l(s);
            const b = r(s);
            if (typeof a === 'number' && typeof b === 'number') return a + b;
            if (typeof a === 'string' && typeof b === 'string') return a + b;
            return binaryOp('+', a, b);
          };
        }
        return (s) => binaryOp(op, l(s), r(s));
      }
      case 'UnaryOp': {
        const o = this.expr(e.operand);
        const op = e.op;
        return (s) => unaryOp(op, o(s));
      }
      case 'BoolOp': {
        const vals = e.values.map((v) => this.expr(v));
        if (e.op === 'and') {
          return (s) => {
            let v: unknown = true;
            for (const f of vals) {
              v = f(s);
              if (!truthy(v)) return v;
            }
            return v;
          };
        }
        return (s) => {
          let v: unknown = false;
          for (const f of vals) {
            v = f(s);
            if (truthy(v)) return v;
          }
          return v;
        };
      }
      case 'Compare': {
        const left = this.expr(e.left);
        const comps = e.comparators.map((c) => this.expr(c));
        const ops = e.ops;
        if (ops.length === 1) {
          const op = ops[0];
          const c = comps[0];
          return (s) => compareOp(op, left(s), c(s));
        }
        return (s) => {
          let a = left(s);
          for (let i = 0; i < ops.length; i++) {
            const b = comps[i](s);
            if (!compareOp(ops[i], a, b)) return false;
            a = b;
          }
          return true;
        };
      }
      case 'IfExp': {
        const test = this.expr(e.test);
        const body = this.expr(e.body);
        const orelse = this.expr(e.orelse);
        return (s) => (truthy(test(s)) ? body(s) : orelse(s));
      }
      case 'Call':
        return this.call(e.func, e.args);
      case 'Attribute': {
        const obj = this.expr(e.value);
        const attr = e.attr;
        return (s) => getAttr(obj(s), attr);
      }
      case 'Subscript': {
        const obj = this.expr(e.value);
        const key = this.expr(e.slice);
        return (s) => getItem(obj(s), key(s));
      }
      case 'Slice': {
        const lo = e.lower ? this.expr(e.lower) : null;
        const hi = e.upper ? this.expr(e.upper) : null;
        const st = e.step ? this.expr(e.step) : null;
        return (s) => new SliceObj(lo ? (lo(s) as number) : null, hi ? (hi(s) as number) : null, st ? (st(s) as number) : null);
      }
      case 'List': {
        const elts = this.seqItems(e.elts);
        return (s) => elts(s);
      }
      case 'Tuple': {
        const elts = this.seqItems(e.elts);
        return (s) => makeTuple(elts(s));
      }
      case 'Set': {
        const elts = this.seqItems(e.elts);
        return (s) => new PySet(elts(s));
      }
      case 'Dict': {
        const keys = e.keys.map((k) => (k ? this.expr(k) : null));
        const vals = e.values.map((v) => this.expr(v));
        return (s) => {
          const d = new PyDict();
          for (let i = 0; i < vals.length; i++) {
            const k = keys[i];
            if (k) d.set(k(s), vals[i](s));
            else {
              const src = vals[i](s);
              if (src instanceof PyDict) for (const [kk, vv] of src.entries()) d.set(kk, vv);
              else for (const [kk, vv] of Object.entries(src as object)) d.set(kk, vv);
            }
          }
          return d;
        };
      }
      case 'Starred':
        throw new PyException('SyntaxError', "can't use starred expression here");
      case 'Lambda': {
        const make = this.functionMaker('<lambda>', e.params, this.expr(e.body), true);
        return (s) => make(s);
      }
      case 'ListComp': {
        const gen = this.comprehension(e.gens, this.expr(e.elt));
        return (s) => [...gen(s)];
      }
      case 'SetComp': {
        const gen = this.comprehension(e.gens, this.expr(e.elt));
        return (s) => new PySet(gen(s));
      }
      case 'GeneratorExp': {
        const gen = this.comprehension(e.gens, this.expr(e.elt));
        return (s) => gen(s);
      }
      case 'DictComp': {
        const key = this.expr(e.key);
        const value = this.expr(e.value);
        const gen = this.comprehension(e.gens, (s) => [key(s), value(s)]);
        return (s) => PyDict.fromEntries(gen(s) as Iterable<[unknown, unknown]>);
      }
      case 'NamedExpr': {
        const v = this.expr(e.value);
        const target = e.target;
        return (s) => {
          const val = v(s);
          // walrus binds in the enclosing function scope, not the comprehension
          let sc: Scope = s;
          while (sc.vars.has('.comp') && sc.parent) sc = sc.parent;
          sc.assign(target, val);
          return val;
        };
      }
    }
  }

  private seqItems(elts: Expr[]): (s: Scope) => unknown[] {
    const fns = elts.map((x) => (x.k === 'Starred' ? { star: true, f: this.expr(x.value) } : { star: false, f: this.expr(x) }));
    if (!fns.some((f) => f.star)) {
      const plain = fns.map((f) => f.f);
      return (s) => plain.map((f) => f(s));
    }
    return (s) => {
      const out: unknown[] = [];
      for (const { star, f } of fns) {
        if (star) out.push(...iterate(f(s)));
        else out.push(f(s));
      }
      return out;
    };
  }

  private comprehension(gens: Comprehension[], elt: ExprFn): (s: Scope) => Iterable<unknown> {
    const compiled = gens.map((g) => ({
      target: this.assigner(g.target),
      iter: this.expr(g.iter),
      ifs: g.ifs.map((i) => this.expr(i)),
    }));
    const interp = this;
    return (outer: Scope) => {
      // the first iterable is evaluated in the enclosing scope, eagerly
      const firstIter = iterate(compiled[0].iter(outer));
      const scope = new Scope(outer, interp);
      scope.vars.set('.comp', true);
      function* run(level: number): Generator<unknown> {
        const g = compiled[level];
        const it = level === 0 ? firstIter : iterate(g.iter(scope));
        outerLoop: for (const item of it) {
          g.target(scope, item);
          for (const cond of g.ifs) if (!truthy(cond(scope))) continue outerLoop;
          if (level === compiled.length - 1) yield elt(scope);
          else yield* run(level + 1);
        }
      }
      return run(0);
    };
  }

  private call(funcExpr: Expr, args: Arg[]): ExprFn {
    const func = this.expr(funcExpr);
    const simple = args.every((a) => a.kind === 'pos');
    const argFns = args.map((a) => ({ kind: a.kind, name: a.name, f: this.expr(a.value) }));
    if (simple) {
      const fs = argFns.map((a) => a.f);
      return (s) => {
        const fn = func(s);
        const vals = fs.map((f) => f(s));
        return callValue(fn, vals);
      };
    }
    return (s) => {
      const fn = func(s);
      const pos: unknown[] = [];
      const kw: Record<string, unknown> = {};
      for (const a of argFns) {
        switch (a.kind) {
          case 'pos':
            pos.push(a.f(s));
            break;
          case 'star':
            pos.push(...iterate(a.f(s)));
            break;
          case 'kw':
            if (a.name! in kw) throw typeError(`keyword argument repeated: ${a.name}`);
            kw[a.name!] = a.f(s);
            break;
          case 'dstar': {
            const d = a.f(s);
            const entries = d instanceof PyDict ? d.entries() : Object.entries(d as object);
            for (const [k, v] of entries) {
              if (typeof k !== 'string') throw typeError('keywords must be strings');
              if (k in kw) throw typeError(`got multiple values for keyword argument '${k}'`);
              kw[k] = v;
            }
            break;
          }
        }
      }
      return callValue(fn, pos, kw);
    };
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function inplaceOp(op: string, cur: unknown, val: unknown): unknown {
  // lists are mutated in place for +=
  if (op === '+' && Array.isArray(cur) && !Object.isFrozen(cur)) {
    cur.push(...iterate(val));
    return cur;
  }
  if (op === '|' && cur instanceof PyDict && val instanceof PyDict) {
    for (const [k, v] of val.entries()) cur.set(k, v);
    return cur;
  }
  if (typeof cur === 'object' && cur !== null) {
    const name = { '+': '__iadd__', '-': '__isub__', '*': '__imul__' }[op];
    if (name && typeof (cur as any)[name] === 'function') return (cur as any)[name](val);
  }
  return binaryOp(op, cur, val);
}

function bindArguments(name: string, params: Param[], defaults: unknown[], args: unknown[], kwargs: Record<string, unknown>, scope: Scope): void {
  let ai = 0;
  const used = new Set<string>();
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p.kind === 'normal') {
      if (ai < args.length) {
        if (p.name in kwargs) throw typeError(`${name}() got multiple values for argument '${p.name}'`);
        scope.vars.set(p.name, args[ai++]);
      } else if (p.name in kwargs) {
        scope.vars.set(p.name, kwargs[p.name]);
        used.add(p.name);
      } else if (defaults[i] !== undefined || p.default) {
        scope.vars.set(p.name, defaults[i]);
      } else throw typeError(`${name}() missing required positional argument: '${p.name}'`);
    } else if (p.kind === 'star') {
      scope.vars.set(p.name, makeTuple(args.slice(ai)));
      ai = args.length;
    } else if (p.kind === 'kwonly') {
      if (p.name in kwargs) {
        scope.vars.set(p.name, kwargs[p.name]);
        used.add(p.name);
      } else if (p.default) scope.vars.set(p.name, defaults[i]);
      else throw typeError(`${name}() missing required keyword-only argument: '${p.name}'`);
    }
  }
  if (ai < args.length) throw typeError(`${name}() takes ${params.filter((p) => p.kind === 'normal').length} positional arguments but ${args.length} were given`);
  const dstar = params.find((p) => p.kind === 'dstar');
  const extra = Object.keys(kwargs).filter((k) => !used.has(k));
  if (dstar) scope.vars.set(dstar.name, PyDict.fromEntries(extra.map((k) => [k, kwargs[k]])));
  else if (extra.length) throw typeError(`${name}() got an unexpected keyword argument '${extra[0]}'`);
}

export function toPyException(err: unknown): PyException {
  if (err instanceof PyException) return err;
  if (err instanceof RangeError) return new PyException('RecursionError' in {} ? 'RecursionError' : 'RuntimeError', err.message);
  if (err instanceof TypeError) return new PyException('TypeError', err.message);
  if (err instanceof Error) return new PyException('Exception', err.message);
  return new PyException('Exception', String(err));
}

function excMatches(e: PyException, type: unknown): boolean {
  if (Array.isArray(type)) return type.some((t) => excMatches(e, t));
  if (typeof type === 'function' && (type as any).__exc_name__) return e.isInstance((type as any).__exc_name__);
  if (typeof type === 'function') return e instanceof (type as any);
  throw typeError('catching classes that do not inherit from BaseException is not allowed');
}

export { isKwargs, typeName };
