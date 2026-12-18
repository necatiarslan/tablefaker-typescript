/** Logging and small helpers (port of tablefaker/util.py). */
import { PyDateTime, strftime } from './python/modules/datetime.js';

export const FOREGROUND_COLOR = {
  BLACK: '\x1b[30m',
  RED: '\x1b[31m',
  GREEN: '\x1b[32m',
  YELLOW: '\x1b[33m',
  BLUE: '\x1b[34m',
  MAGENTA: '\x1b[35m',
  CYAN: '\x1b[36m',
  WHITE: '\x1b[37m',
  BRIGHT_BLACK: '\x1b[90m',
  BRIGHT_RED: '\x1b[91m',
  BRIGHT_GREEN: '\x1b[92m',
  BRIGHT_YELLOW: '\x1b[93m',
  BRIGHT_BLUE: '\x1b[94m',
  BRIGHT_MAGENTA: '\x1b[95m',
  BRIGHT_CYAN: '\x1b[96m',
  BRIGHT_WHITE: '\x1b[97m',
  RESET: '\x1b[0m',
} as const;

export const BACKGROUND_COLOR = {
  BLACK: '\x1b[40m',
  RED: '\x1b[41m',
  GREEN: '\x1b[42m',
  YELLOW: '\x1b[43m',
  BLUE: '\x1b[44m',
  MAGENTA: '\x1b[45m',
  CYAN: '\x1b[46m',
  WHITE: '\x1b[47m',
  RESET: '\x1b[0m',
} as const;

export const TEXT_ATTRIBUTES = {
  BOLD: '\x1b[1m',
  UNDERLINE: '\x1b[4m',
  BLINK: '\x1b[5m',
  INVERSE: '\x1b[7m',
  HIDDEN: '\x1b[8m',
  RESET: '\x1b[0m',
} as const;

let silent = process.env.TABLEFAKER_SILENT === '1' || process.env.TABLEFAKER_SILENT === 'true';

/** Turn console output (logs and progress bars) on or off. */
export function setSilent(value: boolean): void {
  silent = value;
}
export function isSilent(): boolean {
  return silent;
}

function callerName(): string {
  const stack = new Error().stack?.split('\n').slice(1) ?? [];
  // outermost named frame that is not `log`, like the Python implementation
  let caller = '';
  for (const line of stack) {
    const m = /at (?:async )?(?:[\w$]+\.)*([\w$]+) \(/.exec(line);
    if (m && m[1] !== 'log' && m[1] !== 'callerName') {
      caller = m[1];
      break;
    }
  }
  return caller.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() || '<module>';
}

export function log(message: string, messageColor: string = FOREGROUND_COLOR.RESET): void {
  if (silent) return;
  console.log(`[tablefaker][${callerName()}] - ${messageColor}${message}${FOREGROUND_COLOR.RESET}`);
}

export function getTempFilename(fileName: string | null = null): string {
  const name = fileName ?? 'exported_file';
  return `${name}_${strftime('%Y-%m-%d_%H-%M-%S-%f', PyDateTime.now())}`;
}

export function parseNullPercentage(value: unknown): number {
  let v = value;
  if (typeof v === 'string' && v.endsWith('%')) v = parseFloatStrict(v.slice(0, -1));
  if (typeof v === 'string' && v.startsWith('%')) v = parseFloatStrict(v.slice(1));
  if (typeof v === 'boolean') v = v ? 1 : 0;
  if (typeof v === 'number' && !Number.isNaN(v)) {
    if (v >= 0 && v <= 1) return v;
    if (v >= 0 && v <= 100) return v / 100;
  }
  return 0;
}

function parseFloatStrict(s: string): number {
  const t = s.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) throw new Error(`could not convert string to float: '${s}'`);
  return Number(t);
}

/** Backward-compatible alias for the misspelled Python name. */
export const parseNullPercentge = parseNullPercentage;

export function getFileExtension(fileType: string): string {
  switch (fileType) {
    case 'csv':
      return '.csv';
    case 'json':
      return '.json';
    case 'parquet':
      return '.parquet';
    case 'excel':
      return '.xlsx';
    case 'sql':
      return '.sql';
    case 'deltalake':
      return '';
    default:
      return '.txt';
  }
}

export function getLengthWithoutColorCodes(text: string): number {
  return text.replace(/\x1b\[([0-9;]*)m/g, '').length;
}

export function progressBar(
  iteration = 1,
  length = 1,
  suffix = 'Complete',
  barColor: string = FOREGROUND_COLOR.BRIGHT_GREEN,
  rowCountColor: string = FOREGROUND_COLOR.BLUE,
  percentColor: string = FOREGROUND_COLOR.CYAN,
  suffixColor: string = FOREGROUND_COLOR.YELLOW,
): void {
  if (silent) return;
  const fillLength = 20;
  const fill = '━━';
  const R = FOREGROUND_COLOR.RESET;
  const percent = percentColor + (100 * (iteration / length)).toFixed(1) + '%' + R;
  const filled = Math.floor((fillLength * iteration) / length);
  const bar = barColor + fill.repeat(filled) + FOREGROUND_COLOR.MAGENTA + fill.repeat(fillLength - filled) + R;
  const rowCount = rowCountColor + `${iteration}/${length}` + R;
  let text = `\rProgress: ${bar} ${rowCount} • ${percent} • ${suffixColor + suffix + R}`;
  const lineLength = process.stdout.columns || 80;
  if (getLengthWithoutColorCodes(text) > lineLength) text = text.slice(0, lineLength);
  else text += ' '.repeat(Math.max(0, lineLength - text.length));
  process.stdout.write(text);
  if (iteration >= length) process.stdout.write('\n');
}

/** Print elapsed time, memory and CPU usage like the Python version. */
export function printSysStats(startTime: number, startCpu: NodeJS.CpuUsage): void {
  if (silent) return;
  const elapsedMs = Date.now() - startTime;
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  const ms = String(elapsedMs % 1000).padStart(3, '0');
  const memory = (process.memoryUsage().rss / (1024 * 1024)).toFixed(2) + ' MB';
  const cpu = process.cpuUsage(startCpu);
  const cpuPct = elapsedMs > 0 ? (((cpu.user + cpu.system) / 1000 / elapsedMs) * 100).toFixed(2) : '0.00';
  log(`Elapsed:${minutes}:${seconds}:${ms}, Memory:${memory}, CPU:${cpuPct}%`, FOREGROUND_COLOR.GREEN);
}
