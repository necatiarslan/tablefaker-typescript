#!/usr/bin/env node
/** Command line interface (port of tablefaker/cli.py). */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateRelationships } from './relationships.js';
import { generateModelMetrics } from './semanticModelMetrics.js';
import { generateSemanticView } from './semanticView.js';
import { toTarget } from './tablefaker.js';

export function getDescription(): string {
  return 'more detail: https://github.com/necatiarslan/table-faker/blob/main/README.md ';
}

interface OptionSpec {
  flag: string;
  dest: string;
  kind: 'string' | 'int' | 'bool';
  help: string;
  choices?: string[];
  default?: unknown;
}

const OPTIONS: OptionSpec[] = [
  { flag: '--config', dest: 'config', kind: 'string', help: 'Config yaml file path (required for data generation, relationships, and semantic views)' },
  { flag: '--file_type', dest: 'file_type', kind: 'string', help: 'Target file type (csv,json,parquet,excel)' },
  { flag: '--target', dest: 'target', kind: 'string', help: 'Target folder/file' },
  { flag: '--seed', dest: 'seed', kind: 'int', help: 'Override seed value for deterministic output' },
  { flag: '--infer-attrs', dest: 'infer_attrs', kind: 'string', choices: ['true', 'false'], help: 'Override infer_entity_attrs_by_name (true/false)' },
  { flag: '--relationships', dest: 'relationships', kind: 'bool', help: 'Generate relationships YAML file' },
  { flag: '--semantic-view', dest: 'semantic_view', kind: 'bool', help: 'Generate semantic view YAML file' },
  { flag: '--generate-metrics', dest: 'generate_metrics', kind: 'string', help: 'Generate business metrics from semantic view YAML file' },
  { flag: '--num-metrics', dest: 'num_metrics', kind: 'int', default: 10, help: 'Number of metrics to generate (default: 10)' },
  { flag: '--llm-config', dest: 'llm_config', kind: 'string', help: 'Path to LLM config file (default: llm.config in current dir)' },
];

export class ArgumentError extends Error {
  constructor(
    message: string,
    readonly exitCode = 2,
  ) {
    super(message);
  }
}

function usage(): string {
  const parts = OPTIONS.map((o) => (o.kind === 'bool' ? `[${o.flag}]` : `[${o.flag} ${o.dest.toUpperCase()}]`));
  return `usage: tablefaker [-h] ${parts.join(' ')}`;
}

export function helpText(): string {
  const lines = [usage(), '', getDescription(), '', 'options:', '  -h, --help            show this help message and exit'];
  for (const o of OPTIONS) {
    const head = o.kind === 'bool' ? `  ${o.flag}` : `  ${o.flag} ${o.choices ? `{${o.choices.join(',')}}` : o.dest.toUpperCase()}`;
    lines.push(head.length < 24 ? head.padEnd(24) + o.help : `${head}\n${' '.repeat(24)}${o.help}`);
  }
  return lines.join('\n');
}

export function parseArgs(argv: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const o of OPTIONS) args[o.dest] = o.kind === 'bool' ? false : (o.default ?? null);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      args.help = true;
      continue;
    }
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const matches = OPTIONS.filter((o) => o.flag === flag);
    const opt = matches[0] ?? (flag.startsWith('--') ? OPTIONS.filter((o) => o.flag.startsWith(flag)).at(0) : undefined);
    if (!opt) throw new ArgumentError(`${usage()}\ntablefaker: error: unrecognized arguments: ${a}`);
    if (opt.kind === 'bool') {
      args[opt.dest] = true;
      continue;
    }
    const value = inline ?? argv[++i];
    if (value === undefined) throw new ArgumentError(`${usage()}\ntablefaker: error: argument ${opt.flag}: expected one argument`);
    if (opt.kind === 'int') {
      if (!/^[+-]?\d+$/.test(value.trim())) throw new ArgumentError(`${usage()}\ntablefaker: error: argument ${opt.flag}: invalid int value: '${value}'`);
      args[opt.dest] = parseInt(value, 10);
    } else {
      if (opt.choices && !opt.choices.includes(value)) {
        throw new ArgumentError(`${usage()}\ntablefaker: error: argument ${opt.flag}: invalid choice: '${value}' (choose from ${opt.choices.map((c) => `'${c}'`).join(', ')})`);
      }
      args[opt.dest] = value;
    }
  }
  return args;
}

/** Run the CLI. Returns the process exit code. */
export async function main(argv: string[] = process.argv.slice(2), print: (s: string) => void = (s) => console.log(s)): Promise<number> {
  let args: Record<string, unknown>;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof ArgumentError) {
      console.error(e.message);
      return e.exitCode;
    }
    throw e;
  }
  if (args.help) {
    print(helpText());
    return 0;
  }

  let configSource: string | null = null;
  if (args.generate_metrics) {
    // --generate-metrics doesn't need --config
  } else if (args.config !== null) {
    configSource = args.config as string;
  } else {
    print('Missing --config parameter. Use --help for more detail.');
    print('Note: --generate-metrics does not require --config');
    return 0;
  }

  const fileType = (args.file_type as string | null) ?? 'csv';
  const target = (args.target as string | null) ?? '.';
  const options: Record<string, unknown> = {};
  if (args.seed !== null) options.seed = args.seed;
  if (args.infer_attrs !== null) options.inferAttrs = args.infer_attrs;

  if (args.generate_metrics) {
    const numMetrics = (args.num_metrics as number) ?? 10;
    const out = await generateModelMetrics(args.generate_metrics as string, (args.llm_config as string | null) ?? null, numMetrics, target);
    print(`Generated ${numMetrics} business metrics written to ${out}`);
  } else if (typeof configSource === 'string') {
    if (args.relationships) {
      print(`Relationships written to ${generateRelationships(configSource, target)}`);
    } else if (args.semantic_view) {
      const out = await generateSemanticView(configSource, target, (args.llm_config as string | null) ?? null);
      print(`Semantic view written to ${out}`);
    } else {
      toTarget(fileType, configSource, target, null, options);
    }
  } else {
    print('Wrong paramater(s)');
    print(getDescription());
  }
  return 0;
}

function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
      process.exit(1);
    },
  );
}
