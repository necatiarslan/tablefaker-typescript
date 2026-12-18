/** FK -> PK relationship extraction (port of tablefaker/relationships.py). */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Config, type ConfigSource, dumpYaml } from './config.js';

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Evaluate a comma separated list of Python literals (like ast.literal_eval of a tuple). Returns null on failure. */
export function literalEvalArgs(args: string): unknown[] | null {
  const out: unknown[] = [];
  let i = 0;
  const s = args;
  const skipWs = () => {
    while (i < s.length && /\s/.test(s[i])) i++;
  };
  skipWs();
  if (i >= s.length) return [];
  while (i < s.length) {
    skipWs();
    const c = s[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      let str = '';
      while (j < s.length && s[j] !== c) {
        if (s[j] === '\\' && j + 1 < s.length) {
          str += s[j + 1];
          j += 2;
          continue;
        }
        str += s[j++];
      }
      if (j >= s.length) return null;
      out.push(str);
      i = j + 1;
    } else {
      const m = /^([+-]?\d+(\.\d*)?([eE][+-]?\d+)?|True|False|None)/.exec(s.slice(i));
      if (!m) return null;
      const t = m[1];
      out.push(t === 'True' ? true : t === 'False' ? false : t === 'None' ? null : Number(t));
      i += t.length;
    }
    skipWs();
    if (i >= s.length) break;
    if (s[i] !== ',') return null;
    i++;
    skipWs();
  }
  return out;
}

function outputPath(configSource: ConfigSource, targetFilePath: string | null, suffix: string, dictName: string): string {
  let defaultName: string;
  let srcDir: string;
  if (typeof configSource === 'string') {
    defaultName = `${path.basename(configSource, path.extname(configSource))}${suffix}`;
    srcDir = path.dirname(configSource) || '.';
  } else {
    defaultName = dictName;
    srcDir = '.';
  }
  let out: string;
  if (targetFilePath === null || targetFilePath === undefined || targetFilePath === '' || targetFilePath === '.') out = path.join(srcDir, defaultName);
  else out = isDir(targetFilePath) ? path.join(targetFilePath, defaultName) : targetFilePath;
  mkdirSync(path.dirname(out) || '.', { recursive: true });
  return out;
}
export { outputPath as _outputPath };

export function generateRelationships(configSource: ConfigSource, targetFilePath: string | null = null): string {
  if (typeof configSource !== 'string' && (configSource === null || typeof configSource !== 'object')) {
    throw new Error('Unsupported config source for relationships generation');
  }
  const conf = new Config(configSource);
  const tables = conf.config.tables ?? [];
  const tablePks: Record<string, string> = {};
  for (const t of tables) {
    const pk = (t.columns ?? []).find((c) => c.is_primary_key);
    if (pk) tablePks[t.table_name] = pk.column_name;
  }
  const fk = new Map<string, { left: string; right: string; pairs: Map<string, [string, string]> }>();
  for (const t of tables) {
    for (const col of t.columns ?? []) {
      const cmd = col.data;
      if (typeof cmd !== 'string' || !cmd.includes('foreign_key(')) continue;
      const idx = cmd.indexOf('foreign_key(');
      const end = cmd.indexOf(')', idx);
      if (end === -1) continue;
      const parsed = literalEvalArgs(cmd.slice(idx + 'foreign_key('.length, end));
      if (!parsed || parsed.length < 2) continue;
      const [rightTable, rightCol] = parsed as [string, string];
      if (typeof rightTable === 'string' && tablePks[rightTable] === rightCol) {
        const key = `${t.table_name}\u0000${rightTable}`;
        let entry = fk.get(key);
        if (!entry) {
          entry = { left: t.table_name, right: rightTable, pairs: new Map() };
          fk.set(key, entry);
        }
        entry.pairs.set(`${col.column_name}\u0000${rightCol}`, [col.column_name, rightCol]);
      }
    }
  }
  const relationships = [...fk.values()].map((e) => ({
    name: `${e.left}_to_${e.right}`,
    left_table: e.left,
    right_table: e.right,
    relationship_columns: [...e.pairs.values()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map(([l, r]) => ({ left_column: l, right_column: r })),
    join_type: 'left_outer',
    relationship_type: 'many_to_one',
  }));
  const out = outputPath(configSource, targetFilePath, '_table_relationships.yml', 'table_relationships.yml');
  writeFileSync(out, dumpYaml({ relationships }), 'utf-8');
  return out;
}
