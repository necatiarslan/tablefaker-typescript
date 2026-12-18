/** Dispatch a generated frame to the writer for a file type (call_export_function in Python). */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Frame } from '../frame.js';
import { writeDeltaLake } from './deltalake.js';
import { frameToXlsx } from './excel.js';
import { frameToParquet } from './parquet.js';
import { frameToCsv, frameToJson, frameToSql } from './text.js';

export { frameToCsv, frameToJson, frameToSql, frameToXlsx, frameToParquet, writeDeltaLake };
export { parseParquetType, SUPPORTED_PARQUET_TYPES } from './parquet.js';

export function exportFrame(frame: Frame, fileType: string, targetFilePath: string): void {
  const dir = path.dirname(targetFilePath);
  if (fileType !== 'deltalake' && dir && dir !== '.') mkdirSync(dir, { recursive: true });
  switch (fileType) {
    case 'csv':
      writeFileSync(targetFilePath, frameToCsv(frame), 'utf-8');
      break;
    case 'json':
      writeFileSync(targetFilePath, frameToJson(frame), 'utf-8');
      break;
    case 'excel':
      writeFileSync(targetFilePath, frameToXlsx(frame));
      break;
    case 'parquet':
      writeFileSync(targetFilePath, new Uint8Array(frameToParquet(frame).buffer));
      break;
    case 'sql':
      writeFileSync(targetFilePath, frameToSql(frame), 'utf-8');
      break;
    case 'deltalake':
      writeDeltaLake(frame, targetFilePath);
      break;
    default:
      throw new Error(`Wrong file_type = ${fileType}`);
  }
}
