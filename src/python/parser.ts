/**
 * Recursive-descent parser for the Python subset used in tablefaker YAML
 * `data` expressions and multi-line blocks.
 */
import { Token, decodeEscapes, syntaxError, tokenize } from './lexer.js';

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

export type Expr =
  | { k: 'Const'; value: unknown }
  | { k: 'Name'; id: string }
  | { k: 'FString'; parts: Array<string | { expr: Expr; conv: string; spec: Expr | null }> }
  | { k: 'BinOp'; op: string; left: Expr; right: Expr }
  | { k: 'UnaryOp'; op: string; operand: Expr }
  | { k: 'BoolOp'; op: 'and' | 'or'; values: Expr[] }
  | { k: 'Compare'; left: Expr; ops: string[]; comparators: Expr[] }
  | { k: 'IfExp'; test: Expr; body: Expr; orelse: Expr }
  | { k: 'Call'; func: Expr; args: Arg[] }
  | { k: 'Attribute'; value: Expr; attr: string }
  | { k: 'Subscript'; value: Expr; slice: Expr }
  | { k: 'Slice'; lower: Expr | null; upper: Expr | null; step: Expr | null }
  | { k: 'List'; elts: Expr[] }
  | { k: 'Tuple'; elts: Expr[] }
  | { k: 'Set'; elts: Expr[] }
  | { k: 'Dict'; keys: Array<Expr | null>; values: Expr[] }
  | { k: 'Starred'; value: Expr }
  | { k: 'Lambda'; params: Param[]; body: Expr }
  | { k: 'ListComp' | 'SetComp' | 'GeneratorExp'; elt: Expr; gens: Comprehension[] }
  | { k: 'DictComp'; key: Expr; value: Expr; gens: Comprehension[] }
  | { k: 'NamedExpr'; target: string; value: Expr };

export interface Arg {
  kind: 'pos' | 'kw' | 'star' | 'dstar';
  name?: string;
  value: Expr;
}

export interface Param {
  name: string;
  kind: 'normal' | 'star' | 'dstar' | 'kwonly';
  default: Expr | null;
}

export interface Comprehension {
  target: Expr;
  iter: Expr;
  ifs: Expr[];
}

export type Stmt =
  | { k: 'Expr'; value: Expr; line: number }
  | { k: 'Assign'; targets: Expr[]; value: Expr; line: number }
  | { k: 'AugAssign'; target: Expr; op: string; value: Expr; line: number }
  | { k: 'Return'; value: Expr | null; line: number }
  | { k: 'If'; test: Expr; body: Stmt[]; orelse: Stmt[]; line: number }
  | { k: 'While'; test: Expr; body: Stmt[]; orelse: Stmt[]; line: number }
  | { k: 'For'; target: Expr; iter: Expr; body: Stmt[]; orelse: Stmt[]; line: number }
  | { k: 'FunctionDef'; name: string; params: Param[]; body: Stmt[]; line: number; decorators?: Expr[] }
  | { k: 'Pass' | 'Break' | 'Continue'; line: number }
  | { k: 'Import'; names: Array<{ name: string; asname: string | null }>; line: number }
  | { k: 'ImportFrom'; module: string; names: Array<{ name: string; asname: string | null }>; line: number }
  | { k: 'Global' | 'Nonlocal'; names: string[]; line: number }
  | { k: 'Delete'; targets: Expr[]; line: number }
  | { k: 'Assert'; test: Expr; msg: Expr | null; line: number }
  | { k: 'Raise'; exc: Expr | null; line: number }
  | { k: 'Try'; body: Stmt[]; handlers: Handler[]; orelse: Stmt[]; finalbody: Stmt[]; line: number }
  | { k: 'With'; items: Array<{ expr: Expr; target: Expr | null }>; body: Stmt[]; line: number };

export interface Handler {
  type: Expr | null;
  name: string | null;
  body: Stmt[];
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

const AUG_OPS = new Set(['+=', '-=', '*=', '/=', '//=', '%=', '**=', '>>=', '<<=', '&=', '|=', '^=', '@=']);
const COMPARE_OPS = new Set(['<', '>', '==', '>=', '<=', '!=']);
const KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
  'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or',
  'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

class Parser {
  private pos = 0;
  constructor(private readonly toks: Token[]) {}

  private get tok(): Token {
    return this.toks[this.pos];
  }
  private peek(n = 1): Token {
    return this.toks[Math.min(this.pos + n, this.toks.length - 1)];
  }
  private next(): Token {
    return this.toks[this.pos++];
  }
  private isOp(v: string): boolean {
    return this.tok.type === 'OP' && this.tok.value === v;
  }
  private isKw(v: string): boolean {
    return this.tok.type === 'NAME' && this.tok.value === v;
  }
  private eatOp(v: string): boolean {
    if (this.isOp(v)) {
      this.pos++;
      return true;
    }
    return false;
  }
  private eatKw(v: string): boolean {
    if (this.isKw(v)) {
      this.pos++;
      return true;
    }
    return false;
  }
  private expectOp(v: string): void {
    if (!this.eatOp(v)) this.fail(`expected '${v}'`);
  }
  private expectKw(v: string): void {
    if (!this.eatKw(v)) this.fail(`expected '${v}'`);
  }
  private fail(msg: string): never {
    const t = this.tok;
    const got = t.type === 'EOF' ? 'end of input' : t.type === 'NEWLINE' ? 'end of line' : `'${t.value}'`;
    throw syntaxError(`invalid syntax: ${msg}, got ${got}`, t.line);
  }
  private name(): string {
    const t = this.tok;
    if (t.type !== 'NAME' || KEYWORDS.has(t.value)) this.fail('expected a name');
    this.pos++;
    return t.value;
  }

  // ----- statements -------------------------------------------------------

  parseModule(): Stmt[] {
    const body: Stmt[] = [];
    while (this.tok.type !== 'EOF') {
      if (this.tok.type === 'NEWLINE') {
        this.pos++;
        continue;
      }
      body.push(...this.statement());
    }
    return body;
  }

  private block(): Stmt[] {
    // after ':'
    if (this.tok.type !== 'NEWLINE') {
      return this.simpleStatements();
    }
    this.next();
    while (this.tok.type === 'NEWLINE') this.next();
    if (this.tok.type !== 'INDENT') this.fail('expected an indented block');
    this.next();
    const body: Stmt[] = [];
    while (this.tok.type !== 'DEDENT' && this.tok.type !== 'EOF') {
      if (this.tok.type === 'NEWLINE') {
        this.next();
        continue;
      }
      body.push(...this.statement());
    }
    if (this.tok.type === 'DEDENT') this.next();
    return body;
  }

  private statement(): Stmt[] {
    const t = this.tok;
    const line = t.line;
    if (t.type === 'OP' && t.value === '@') {
      const decorators: Expr[] = [];
      while (this.eatOp('@')) {
        decorators.push(this.test());
        if (this.tok.type === 'NEWLINE') this.next();
        else this.fail('expected newline after decorator');
      }
      if (!this.isKw('def')) this.fail('decorators are only supported on functions');
      const [fn] = this.statement();
      (fn as Extract<Stmt, { k: 'FunctionDef' }>).decorators = decorators;
      return [fn];
    }
    if (t.type === 'NAME') {
      switch (t.value) {
        case 'if':
          return [this.ifStmt()];
        case 'while': {
          this.next();
          const test = this.namedExprTest();
          this.expectOp(':');
          const body = this.block();
          let orelse: Stmt[] = [];
          if (this.isKw('else')) {
            this.next();
            this.expectOp(':');
            orelse = this.block();
          }
          return [{ k: 'While', test, body, orelse, line }];
        }
        case 'for': {
          this.next();
          const target = this.targetList();
          this.expectKw('in');
          const iter = this.testList();
          this.expectOp(':');
          const body = this.block();
          let orelse: Stmt[] = [];
          if (this.isKw('else')) {
            this.next();
            this.expectOp(':');
            orelse = this.block();
          }
          return [{ k: 'For', target, iter, body, orelse, line }];
        }
        case 'def': {
          this.next();
          const name = this.name();
          this.expectOp('(');
          const params = this.params(')');
          this.expectOp(')');
          if (this.eatOp('->')) this.test();
          this.expectOp(':');
          const body = this.block();
          return [{ k: 'FunctionDef', name, params, body, line }];
        }
        case 'try':
          return [this.tryStmt()];
        case 'with': {
          this.next();
          const items: Array<{ expr: Expr; target: Expr | null }> = [];
          do {
            const expr = this.test();
            const target = this.eatKw('as') ? this.target() : null;
            items.push({ expr, target });
          } while (this.eatOp(','));
          this.expectOp(':');
          return [{ k: 'With', items, body: this.block(), line }];
        }
        case 'class':
          this.fail('class definitions are not supported');
      }
    }
    return this.simpleStatements();
  }

  private ifStmt(): Stmt {
    const line = this.tok.line;
    this.next(); // if / elif
    const test = this.namedExprTest();
    this.expectOp(':');
    const body = this.block();
    let orelse: Stmt[] = [];
    if (this.isKw('elif')) {
      orelse = [this.ifStmt()];
    } else if (this.isKw('else')) {
      this.next();
      this.expectOp(':');
      orelse = this.block();
    }
    return { k: 'If', test, body, orelse, line };
  }

  private tryStmt(): Stmt {
    const line = this.tok.line;
    this.next();
    this.expectOp(':');
    const body = this.block();
    const handlers: Handler[] = [];
    while (this.isKw('except')) {
      this.next();
      let type: Expr | null = null;
      let name: string | null = null;
      if (!this.isOp(':')) {
        type = this.test();
        if (this.eatKw('as')) name = this.name();
      }
      this.expectOp(':');
      handlers.push({ type, name, body: this.block() });
    }
    let orelse: Stmt[] = [];
    let finalbody: Stmt[] = [];
    if (this.eatKw('else')) {
      this.expectOp(':');
      orelse = this.block();
    }
    if (this.eatKw('finally')) {
      this.expectOp(':');
      finalbody = this.block();
    }
    if (!handlers.length && !finalbody.length) this.fail("expected 'except' or 'finally' block");
    return { k: 'Try', body, handlers, orelse, finalbody, line };
  }

  private simpleStatements(): Stmt[] {
    const out: Stmt[] = [this.simpleStatement()];
    while (this.eatOp(';')) {
      if (this.tok.type === 'NEWLINE' || this.tok.type === 'EOF') break;
      out.push(this.simpleStatement());
    }
    if (this.tok.type === 'NEWLINE') this.next();
    else if (this.tok.type !== 'EOF' && this.tok.type !== 'DEDENT') this.fail('expected end of statement');
    return out;
  }

  private simpleStatement(): Stmt {
    const t = this.tok;
    const line = t.line;
    if (t.type === 'NAME') {
      switch (t.value) {
        case 'pass':
          this.next();
          return { k: 'Pass', line };
        case 'break':
          this.next();
          return { k: 'Break', line };
        case 'continue':
          this.next();
          return { k: 'Continue', line };
        case 'return': {
          this.next();
          const value = this.atStmtEnd() ? null : this.testListStarExpr();
          return { k: 'Return', value, line };
        }
        case 'import': {
          this.next();
          const names: Array<{ name: string; asname: string | null }> = [];
          do {
            const name = this.dottedName();
            names.push({ name, asname: this.eatKw('as') ? this.name() : null });
          } while (this.eatOp(','));
          return { k: 'Import', names, line };
        }
        case 'from': {
          this.next();
          let module = '';
          while (this.isOp('.') || this.isOp('...')) module += this.next().value;
          if (!this.isKw('import')) module += this.dottedName();
          this.expectKw('import');
          const names: Array<{ name: string; asname: string | null }> = [];
          if (this.eatOp('*')) names.push({ name: '*', asname: null });
          else {
            const paren = this.eatOp('(');
            do {
              if (paren && this.isOp(')')) break;
              const name = this.name();
              names.push({ name, asname: this.eatKw('as') ? this.name() : null });
            } while (this.eatOp(','));
            if (paren) this.expectOp(')');
          }
          return { k: 'ImportFrom', module, names, line };
        }
        case 'global':
        case 'nonlocal': {
          this.next();
          const names = [this.name()];
          while (this.eatOp(',')) names.push(this.name());
          return { k: t.value === 'global' ? 'Global' : 'Nonlocal', names, line };
        }
        case 'del': {
          this.next();
          const targets = [this.target()];
          while (this.eatOp(',')) {
            if (this.atStmtEnd()) break;
            targets.push(this.target());
          }
          return { k: 'Delete', targets, line };
        }
        case 'assert': {
          this.next();
          const test = this.test();
          const msg = this.eatOp(',') ? this.test() : null;
          return { k: 'Assert', test, msg, line };
        }
        case 'raise': {
          this.next();
          const exc = this.atStmtEnd() ? null : this.test();
          if (this.eatKw('from')) this.test();
          return { k: 'Raise', exc, line };
        }
      }
    }
    // expression / assignment
    const first = this.testListStarExpr();
    if (this.tok.type === 'OP' && AUG_OPS.has(this.tok.value)) {
      const op = this.next().value.slice(0, -1);
      const value = this.testList();
      return { k: 'AugAssign', target: first, op, value, line };
    }
    if (this.isOp(':') ) {
      // annotated assignment: x: int = 5
      this.next();
      this.test();
      if (this.eatOp('=')) return { k: 'Assign', targets: [first], value: this.testListStarExpr(), line };
      return { k: 'Pass', line };
    }
    if (this.isOp('=')) {
      const targets = [first];
      let value: Expr = first;
      while (this.eatOp('=')) {
        value = this.testListStarExpr();
        targets.push(value);
      }
      targets.pop();
      for (const tg of targets) checkTarget(tg, line);
      return { k: 'Assign', targets, value, line };
    }
    return { k: 'Expr', value: first, line };
  }

  private atStmtEnd(): boolean {
    const t = this.tok;
    return t.type === 'NEWLINE' || t.type === 'EOF' || t.type === 'DEDENT' || (t.type === 'OP' && t.value === ';');
  }

  private dottedName(): string {
    let n = this.name();
    while (this.eatOp('.')) n += '.' + this.name();
    return n;
  }

  private params(close: string): Param[] {
    const params: Param[] = [];
    let kwonly = false;
    while (!this.isOp(close)) {
      if (this.eatOp('**')) {
        params.push({ name: this.name(), kind: 'dstar', default: null });
      } else if (this.eatOp('*')) {
        if (this.isOp(',') || this.isOp(close)) kwonly = true;
        else {
          params.push({ name: this.name(), kind: 'star', default: null });
          kwonly = true;
        }
      } else if (this.eatOp('/')) {
        // positional-only marker: ignore
      } else {
        const name = this.name();
        if (close === ')' && this.eatOp(':')) this.test(); // annotation
        const def = this.eatOp('=') ? this.test() : null;
        params.push({ name, kind: kwonly ? 'kwonly' : 'normal', default: def });
      }
      if (!this.eatOp(',')) break;
    }
    return params;
  }

  // ----- expressions ------------------------------------------------------

  private targetList(): Expr {
    const first = this.target();
    if (!this.isOp(',')) return first;
    const elts = [first];
    while (this.eatOp(',')) {
      if (this.isKw('in') || this.isOp('=')) break;
      elts.push(this.target());
    }
    return { k: 'Tuple', elts };
  }

  private target(): Expr {
    if (this.eatOp('*')) return { k: 'Starred', value: this.orExpr() };
    const e = this.orExpr();
    checkTarget(e, this.tok.line);
    return e;
  }

  testListStarExpr(): Expr {
    const first = this.starOrTest();
    if (!this.isOp(',')) return first;
    const elts = [first];
    while (this.eatOp(',')) {
      if (this.atExprListEnd()) break;
      elts.push(this.starOrTest());
    }
    return { k: 'Tuple', elts };
  }

  private testList(): Expr {
    return this.testListStarExpr();
  }

  private atExprListEnd(): boolean {
    const t = this.tok;
    if (t.type === 'NEWLINE' || t.type === 'EOF' || t.type === 'DEDENT') return true;
    return t.type === 'OP' && ['=', ')', ']', '}', ':', ';'].includes(t.value) || (t.type === 'OP' && AUG_OPS.has(t.value));
  }

  private starOrTest(): Expr {
    if (this.eatOp('*')) return { k: 'Starred', value: this.orExpr() };
    return this.namedExprTest();
  }

  private namedExprTest(): Expr {
    if (this.tok.type === 'NAME' && this.peek().type === 'OP' && this.peek().value === ':=') {
      const target = this.name();
      this.next();
      return { k: 'NamedExpr', target, value: this.test() };
    }
    return this.test();
  }

  test(): Expr {
    if (this.isKw('lambda')) {
      this.next();
      const params = this.params(':');
      this.expectOp(':');
      return { k: 'Lambda', params, body: this.test() };
    }
    const body = this.orTest();
    if (this.isKw('if')) {
      // conditional expression (but not a comprehension 'if', handled by callers)
      this.next();
      const test = this.orTest();
      this.expectKw('else');
      const orelse = this.test();
      return { k: 'IfExp', test, body, orelse };
    }
    return body;
  }

  private testNoCond(): Expr {
    if (this.isKw('lambda')) return this.test();
    return this.orTest();
  }

  private orTest(): Expr {
    const first = this.andTest();
    if (!this.isKw('or')) return first;
    const values = [first];
    while (this.eatKw('or')) values.push(this.andTest());
    return { k: 'BoolOp', op: 'or', values };
  }

  private andTest(): Expr {
    const first = this.notTest();
    if (!this.isKw('and')) return first;
    const values = [first];
    while (this.eatKw('and')) values.push(this.notTest());
    return { k: 'BoolOp', op: 'and', values };
  }

  private notTest(): Expr {
    if (this.eatKw('not')) return { k: 'UnaryOp', op: 'not', operand: this.notTest() };
    return this.comparison();
  }

  private comparison(): Expr {
    const left = this.orExpr();
    const ops: string[] = [];
    const comparators: Expr[] = [];
    for (;;) {
      const t = this.tok;
      let op: string | null = null;
      if (t.type === 'OP' && COMPARE_OPS.has(t.value)) {
        op = t.value;
        this.next();
      } else if (this.isKw('in')) {
        op = 'in';
        this.next();
      } else if (this.isKw('not') && this.peek().type === 'NAME' && this.peek().value === 'in') {
        op = 'not in';
        this.next();
        this.next();
      } else if (this.isKw('is')) {
        this.next();
        op = this.eatKw('not') ? 'is not' : 'is';
      }
      if (!op) break;
      ops.push(op);
      comparators.push(this.orExpr());
    }
    if (!ops.length) return left;
    return { k: 'Compare', left, ops, comparators };
  }

  private binLevel(next: () => Expr, ops: string[]): Expr {
    let left = next();
    while (this.tok.type === 'OP' && ops.includes(this.tok.value)) {
      const op = this.next().value;
      left = { k: 'BinOp', op, left, right: next() };
    }
    return left;
  }

  private orExpr(): Expr {
    return this.binLevel(() => this.xorExpr(), ['|']);
  }
  private xorExpr(): Expr {
    return this.binLevel(() => this.andExpr(), ['^']);
  }
  private andExpr(): Expr {
    return this.binLevel(() => this.shiftExpr(), ['&']);
  }
  private shiftExpr(): Expr {
    return this.binLevel(() => this.arithExpr(), ['<<', '>>']);
  }
  private arithExpr(): Expr {
    return this.binLevel(() => this.term(), ['+', '-']);
  }
  private term(): Expr {
    return this.binLevel(() => this.factor(), ['*', '/', '//', '%', '@']);
  }

  private factor(): Expr {
    if (this.tok.type === 'OP' && (this.tok.value === '-' || this.tok.value === '+' || this.tok.value === '~')) {
      const op = this.next().value;
      const operand = this.factor();
      if (op === '-' && operand.k === 'Const' && typeof operand.value === 'number') return { k: 'Const', value: -operand.value };
      return { k: 'UnaryOp', op, operand };
    }
    return this.power();
  }

  private power(): Expr {
    if (this.isKw('await')) this.next();
    const base = this.atomExpr();
    if (this.eatOp('**')) {
      return { k: 'BinOp', op: '**', left: base, right: this.factor() };
    }
    return base;
  }

  private atomExpr(): Expr {
    let e = this.atom();
    for (;;) {
      if (this.eatOp('(')) {
        e = { k: 'Call', func: e, args: this.callArgs() };
        this.expectOp(')');
      } else if (this.eatOp('[')) {
        e = { k: 'Subscript', value: e, slice: this.subscriptList() };
        this.expectOp(']');
      } else if (this.isOp('.')) {
        this.next();
        const t = this.next();
        if (t.type !== 'NAME') this.fail('expected attribute name');
        e = { k: 'Attribute', value: e, attr: t.value };
      } else break;
    }
    return e;
  }

  private callArgs(): Arg[] {
    const args: Arg[] = [];
    while (!this.isOp(')')) {
      if (this.eatOp('**')) args.push({ kind: 'dstar', value: this.test() });
      else if (this.eatOp('*')) args.push({ kind: 'star', value: this.test() });
      else if (this.tok.type === 'NAME' && this.peek().type === 'OP' && this.peek().value === '=') {
        const name = this.next().value;
        this.next();
        args.push({ kind: 'kw', name, value: this.test() });
      } else {
        const value = this.namedExprTest();
        if (this.isKw('for') || this.isKw('async')) {
          const gens = this.compFor();
          args.push({ kind: 'pos', value: { k: 'GeneratorExp', elt: value, gens } });
        } else args.push({ kind: 'pos', value });
      }
      if (!this.eatOp(',')) break;
    }
    return args;
  }

  private subscriptList(): Expr {
    const first = this.subscript();
    if (!this.isOp(',')) return first;
    const elts = [first];
    while (this.eatOp(',')) {
      if (this.isOp(']')) break;
      elts.push(this.subscript());
    }
    return { k: 'Tuple', elts };
  }

  private subscript(): Expr {
    let lower: Expr | null = null;
    if (!this.isOp(':')) {
      lower = this.namedExprTest();
      if (!this.isOp(':')) return lower;
    }
    this.expectOp(':');
    const upper = this.isOp(':') || this.isOp(']') || this.isOp(',') ? null : this.test();
    let step: Expr | null = null;
    if (this.eatOp(':')) step = this.isOp(']') || this.isOp(',') ? null : this.test();
    return { k: 'Slice', lower, upper, step };
  }

  private compFor(): Comprehension[] {
    const gens: Comprehension[] = [];
    while (this.isKw('for') || this.isKw('async')) {
      this.eatKw('async');
      this.expectKw('for');
      const target = this.targetList();
      this.expectKw('in');
      const iter = this.orTest();
      const ifs: Expr[] = [];
      while (this.isKw('if')) {
        this.next();
        ifs.push(this.testNoCond());
      }
      gens.push({ target, iter, ifs });
    }
    return gens;
  }

  private atom(): Expr {
    const t = this.tok;
    if (t.type === 'NUMBER') {
      this.next();
      return { k: 'Const', value: t.num };
    }
    if (t.type === 'STRING') return this.strings();
    if (t.type === 'NAME') {
      if (t.value === 'None') {
        this.next();
        return { k: 'Const', value: null };
      }
      if (t.value === 'True') {
        this.next();
        return { k: 'Const', value: true };
      }
      if (t.value === 'False') {
        this.next();
        return { k: 'Const', value: false };
      }
      return { k: 'Name', id: this.name() };
    }
    if (t.type === 'OP') {
      switch (t.value) {
        case '(': {
          this.next();
          if (this.eatOp(')')) return { k: 'Tuple', elts: [] };
          const first = this.starOrTest();
          if (this.isKw('for') || this.isKw('async')) {
            const gens = this.compFor();
            this.expectOp(')');
            return { k: 'GeneratorExp', elt: first, gens };
          }
          if (this.eatOp(')')) return first;
          const elts = [first];
          while (this.eatOp(',')) {
            if (this.isOp(')')) break;
            elts.push(this.starOrTest());
          }
          this.expectOp(')');
          return { k: 'Tuple', elts };
        }
        case '[': {
          this.next();
          if (this.eatOp(']')) return { k: 'List', elts: [] };
          const first = this.starOrTest();
          if (this.isKw('for') || this.isKw('async')) {
            const gens = this.compFor();
            this.expectOp(']');
            return { k: 'ListComp', elt: first, gens };
          }
          const elts = [first];
          while (this.eatOp(',')) {
            if (this.isOp(']')) break;
            elts.push(this.starOrTest());
          }
          this.expectOp(']');
          return { k: 'List', elts };
        }
        case '{': {
          this.next();
          if (this.eatOp('}')) return { k: 'Dict', keys: [], values: [] };
          if (this.eatOp('**')) {
            const keys: Array<Expr | null> = [null];
            const values: Expr[] = [this.orExpr()];
            return this.dictRest(keys, values);
          }
          const first = this.starOrTest();
          if (this.eatOp(':')) {
            const value = this.test();
            if (this.isKw('for') || this.isKw('async')) {
              const gens = this.compFor();
              this.expectOp('}');
              return { k: 'DictComp', key: first, value, gens };
            }
            return this.dictRest([first], [value]);
          }
          if (this.isKw('for') || this.isKw('async')) {
            const gens = this.compFor();
            this.expectOp('}');
            return { k: 'SetComp', elt: first, gens };
          }
          const elts = [first];
          while (this.eatOp(',')) {
            if (this.isOp('}')) break;
            elts.push(this.starOrTest());
          }
          this.expectOp('}');
          return { k: 'Set', elts };
        }
        case '...':
          this.next();
          return { k: 'Const', value: null };
      }
    }
    this.fail('expected an expression');
  }

  private dictRest(keys: Array<Expr | null>, values: Expr[]): Expr {
    while (this.eatOp(',')) {
      if (this.isOp('}')) break;
      if (this.eatOp('**')) {
        keys.push(null);
        values.push(this.orExpr());
      } else {
        keys.push(this.test());
        this.expectOp(':');
        values.push(this.test());
      }
    }
    this.expectOp('}');
    return { k: 'Dict', keys, values };
  }

  private strings(): Expr {
    // adjacent string literals are concatenated
    const parts: Array<string | { expr: Expr; conv: string; spec: Expr | null }> = [];
    let anyF = false;
    let isBytes = false;
    while (this.tok.type === 'STRING') {
      const t = this.next();
      isBytes = !!t.bytes;
      if (t.fstring) {
        anyF = true;
        parts.push(...parseFString(t.str!, !!t.raw, t.line));
      } else parts.push(t.str!);
    }
    if (!anyF) {
      const s = parts.join('');
      if (isBytes) return { k: 'Const', value: new Uint8Array([...s].map((c) => c.charCodeAt(0) & 0xff)) };
      return { k: 'Const', value: s };
    }
    return { k: 'FString', parts };
  }
}

function checkTarget(e: Expr, line: number): void {
  switch (e.k) {
    case 'Name':
    case 'Attribute':
    case 'Subscript':
      return;
    case 'Starred':
      return checkTarget(e.value, line);
    case 'Tuple':
    case 'List':
      e.elts.forEach((x) => checkTarget(x, line));
      return;
  }
  throw syntaxError('cannot assign to expression', line);
}

/** Split an f-string body into literal parts and replacement fields. */
function parseFString(body: string, raw: boolean, line: number): Array<string | { expr: Expr; conv: string; spec: Expr | null }> {
  const parts: Array<string | { expr: Expr; conv: string; spec: Expr | null }> = [];
  let lit = '';
  let i = 0;
  const flush = () => {
    if (lit) parts.push(raw ? lit : decodeEscapes(lit, line, false));
    lit = '';
  };
  while (i < body.length) {
    const ch = body[i];
    if (ch === '{') {
      if (body[i + 1] === '{') {
        lit += '{';
        i += 2;
        continue;
      }
      flush();
      // scan to matching '}' taking strings and brackets into account
      let depth = 0;
      let j = i + 1;
      let exprEnd = -1;
      let convPos = -1;
      let specPos = -1;
      let quote: string | null = null;
      for (; j < body.length; j++) {
        const c = body[j];
        if (quote) {
          if (c === quote) quote = null;
          continue;
        }
        if (c === "'" || c === '"') quote = c;
        else if (c === '(' || c === '[' || c === '{') depth++;
        else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
        else if (depth === 0) {
          if (c === '}') break;
          if (c === '!' && body[j + 1] !== '=' && convPos < 0 && specPos < 0) {
            convPos = j;
            if (exprEnd < 0) exprEnd = j;
          } else if (c === ':' && specPos < 0) {
            specPos = j;
            if (exprEnd < 0) exprEnd = j;
            // spec may contain nested {...}; scan to closing brace
            let d2 = 0;
            for (j = j + 1; j < body.length; j++) {
              if (body[j] === '{') d2++;
              else if (body[j] === '}') {
                if (d2 === 0) break;
                d2--;
              }
            }
            break;
          }
        }
      }
      if (j >= body.length) throw syntaxError("f-string: expecting '}'", line);
      if (exprEnd < 0) exprEnd = j;
      let exprSrc = body.slice(i + 1, exprEnd);
      let selfDoc = '';
      if (/=\s*$/.test(exprSrc) && !/[=!<>]=\s*$/.test(exprSrc)) {
        selfDoc = exprSrc;
        exprSrc = exprSrc.replace(/=\s*$/, '');
      }
      const conv = convPos >= 0 ? body.slice(convPos + 1, specPos >= 0 ? specPos : j).trim() : selfDoc ? 'r' : '';
      const specSrc = specPos >= 0 ? body.slice(specPos + 1, j) : null;
      const expr = parseExpression(exprSrc.trim());
      let spec: Expr | null = null;
      if (specSrc !== null) {
        spec = specSrc.includes('{') ? { k: 'FString', parts: parseFString(specSrc, true, line) } : { k: 'Const', value: specSrc };
      }
      if (selfDoc) parts.push(selfDoc);
      parts.push({ expr, conv: selfDoc && specSrc !== null && convPos < 0 ? '' : conv, spec });
      i = j + 1;
    } else if (ch === '}') {
      if (body[i + 1] === '}') {
        lit += '}';
        i += 2;
        continue;
      }
      throw syntaxError("f-string: single '}' is not allowed", line);
    } else {
      lit += ch;
      i++;
    }
  }
  flush();
  return parts;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function parseModule(source: string): Stmt[] {
  return new Parser(tokenize(source)).parseModule();
}

/** Parse a single expression (newlines are allowed, as inside brackets). */
export function parseExpression(source: string): Expr {
  // Wrap in parentheses so that line breaks inside are ignored by the tokenizer,
  // matching how YAML-folded or multi-line `data` values are written.
  const toks = tokenize('(' + source + '\n)');
  const p = new Parser(toks);
  const e = (p as any).atom() as Expr; // the whole thing is a parenthesised atom
  const rest = (p as any).tok as Token;
  if (rest.type !== 'NEWLINE' && rest.type !== 'EOF') throw syntaxError('invalid syntax', rest.line);
  return e;
}
