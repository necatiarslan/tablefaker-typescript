/**
 * Tokenizer for the Python subset understood by the interpreter.
 * Produces NEWLINE / INDENT / DEDENT tokens like CPython's tokenizer.
 */
import { PyException } from './values.js';

export type TokType = 'NAME' | 'NUMBER' | 'STRING' | 'OP' | 'NEWLINE' | 'INDENT' | 'DEDENT' | 'EOF';

export interface Token {
  type: TokType;
  value: string;
  line: number;
  col: number;
  /** For STRING tokens: decoded value, and whether it is an f-string / bytes. */
  str?: string;
  fstring?: boolean;
  bytes?: boolean;
  raw?: boolean;
  /** For NUMBER tokens: parsed value and whether it was written as a float. */
  num?: number;
  isFloat?: boolean;
}

const OPERATORS = [
  '**=', '//=', '>>=', '<<=', '...', '->', ':=',
  '**', '//', '<<', '>>', '<=', '>=', '==', '!=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@=',
  '+', '-', '*', '/', '%', '@', '&', '|', '^', '~', '<', '>', '(', ')', '[', ']', '{', '}', ',', ':', '.', ';', '=',
];

export function syntaxError(msg: string, line?: number): PyException {
  return new PyException('SyntaxError', line !== undefined ? `${msg} (line ${line})` : msg);
}

/** Remove common leading whitespace (like textwrap.dedent). */
export function dedent(src: string): string {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let min = Infinity;
  for (const l of lines) {
    if (l.trim() === '') continue;
    const m = /^[ \t]*/.exec(l)![0].length;
    if (m < min) min = m;
  }
  if (!Number.isFinite(min) || min === 0) return lines.join('\n');
  return lines.map((l) => (l.trim() === '' ? '' : l.slice(min))).join('\n');
}

const ESCAPES: Record<string, string> = {
  '\n': '', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
};

export function decodeEscapes(s: string, line: number, isBytes: boolean): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const n = s[++i];
    if (n === undefined) {
      out += '\\';
      break;
    }
    if (n in ESCAPES) out += ESCAPES[n];
    else if (n >= '0' && n <= '7') {
      let oct = n;
      while (oct.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') oct += s[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (n === 'x') {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw syntaxError('invalid \\x escape', line);
      out += String.fromCharCode(parseInt(hex, 16));
      i += 2;
    } else if (!isBytes && (n === 'u' || n === 'U')) {
      const len = n === 'u' ? 4 : 8;
      const hex = s.slice(i + 1, i + 1 + len);
      if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex)) throw syntaxError(`invalid \\${n} escape`, line);
      out += String.fromCodePoint(parseInt(hex, 16));
      i += len;
    } else if (!isBytes && n === 'N') {
      // \N{NAME} is not supported; keep literally
      out += '\\N';
    } else {
      out += '\\' + n;
    }
  }
  return out;
}

export function tokenize(source: string): Token[] {
  const src = source.replace(/\r\n?/g, '\n');
  const tokens: Token[] = [];
  const indents = [0];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let depth = 0; // bracket depth
  let atLineStart = true;

  const push = (type: TokType, value: string, extra: Partial<Token> = {}) => {
    tokens.push({ type, value, line, col: i - lineStart, ...extra });
  };

  while (i < src.length) {
    if (atLineStart && depth === 0) {
      // measure indentation
      let col = 0;
      let j = i;
      while (j < src.length && (src[j] === ' ' || src[j] === '\t')) {
        col += src[j] === '\t' ? 8 - (col % 8) : 1;
        j++;
      }
      // blank line or comment-only line: skip
      if (j >= src.length || src[j] === '\n' || src[j] === '#') {
        while (j < src.length && src[j] !== '\n') j++;
        i = j;
        if (i < src.length) {
          i++;
          line++;
          lineStart = i;
        }
        continue;
      }
      i = j;
      atLineStart = false;
      if (col > indents[indents.length - 1]) {
        indents.push(col);
        push('INDENT', '');
      } else {
        while (col < indents[indents.length - 1]) {
          indents.pop();
          push('DEDENT', '');
        }
        if (col !== indents[indents.length - 1]) throw syntaxError('unindent does not match any outer indentation level', line);
      }
    }
    const ch = src[i];
    if (ch === '\n') {
      if (depth === 0) {
        push('NEWLINE', '\n');
        atLineStart = true;
      }
      i++;
      line++;
      lineStart = i;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f') {
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '\n') {
      i += 2;
      line++;
      lineStart = i;
      continue;
    }
    // strings (with optional prefix)
    const sm = /^([rRbBuUfF]{0,2})('''|"""|'|")/.exec(src.slice(i, i + 5));
    if (sm && (sm[1] === '' || /^(r|u|b|f|rb|br|fr|rf)$/i.test(sm[1]))) {
      const prefix = sm[1].toLowerCase();
      const quote = sm[2];
      const startLine = line;
      let j = i + sm[0].length;
      let raw = '';
      for (;;) {
        if (j >= src.length) throw syntaxError('unterminated string literal', startLine);
        const c = src[j];
        if (c === '\\') {
          raw += c + (src[j + 1] ?? '');
          if (src[j + 1] === '\n') {
            line++;
            lineStart = j + 2;
          }
          j += 2;
          continue;
        }
        if (src.startsWith(quote, j)) {
          j += quote.length;
          break;
        }
        if (c === '\n') {
          if (quote.length === 1) throw syntaxError('unterminated string literal', startLine);
          line++;
          lineStart = j + 1;
        }
        raw += c;
        j++;
      }
      const isRaw = prefix.includes('r');
      const isBytes = prefix.includes('b');
      const isF = prefix.includes('f');
      const value = isRaw || isF ? raw : decodeEscapes(raw, startLine, isBytes);
      tokens.push({ type: 'STRING', value: src.slice(i, j), line: startLine, col: i - lineStart, str: value, fstring: isF, bytes: isBytes, raw: isRaw });
      i = j;
      continue;
    }
    // numbers
    const nm = /^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)[jJ]?/.exec(src.slice(i));
    if (nm && nm[0] !== '.' && /[\d.]/.test(ch)) {
      const text = nm[0].replace(/_/g, '');
      let num: number;
      let isFloat = false;
      if (/^0[xX]/.test(text)) num = parseInt(text.slice(2), 16);
      else if (/^0[oO]/.test(text)) num = parseInt(text.slice(2), 8);
      else if (/^0[bB]/.test(text)) num = parseInt(text.slice(2), 2);
      else {
        if (/[jJ]$/.test(text)) throw syntaxError('complex numbers are not supported', line);
        num = parseFloat(text);
        isFloat = /[.eE]/.test(text);
      }
      push('NUMBER', nm[0], { num, isFloat });
      i += nm[0].length;
      continue;
    }
    // names
    const idm = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(src.slice(i, i + 256));
    if (idm) {
      push('NAME', idm[0]);
      i += idm[0].length;
      continue;
    }
    // operators
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      if (op === '(' || op === '[' || op === '{') depth++;
      else if (op === ')' || op === ']' || op === '}') depth = Math.max(0, depth - 1);
      push('OP', op);
      i += op.length;
      continue;
    }
    throw syntaxError(`invalid character '${ch}'`, line);
  }
  if (tokens.length && tokens[tokens.length - 1].type !== 'NEWLINE' && tokens[tokens.length - 1].type !== 'DEDENT') push('NEWLINE', '');
  while (indents.length > 1) {
    indents.pop();
    push('DEDENT', '');
  }
  push('EOF', '');
  return tokens;
}
