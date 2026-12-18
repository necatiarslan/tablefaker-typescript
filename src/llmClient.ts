/** OpenAI-compatible LLM client (port of tablefaker/llm_client.py). Uses fetch, so calls are async. */
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadYaml } from './config.js';

export interface LLMConfig {
  enabled?: boolean;
  api_key?: string | null;
  base_url?: string;
  model?: string;
  temperature?: number | null;
  max_tokens?: number | null;
  [key: string]: unknown;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<any>;
  text(): Promise<string>;
}>;

export class LLMClient {
  config: LLMConfig;
  apiKey: string;
  baseUrl: string;
  model: string;
  temperature: number | null | undefined;
  maxTokens: number | null | undefined;
  /** Replaceable transport (tests inject a mock). */
  fetchImpl: FetchLike;

  constructor(configPath: string | null = null, fetchImpl?: FetchLike) {
    this.config = LLMClient.loadConfig(configPath);
    this.apiKey = this.config.api_key || 'not-required';
    let baseUrl = this.config.base_url ?? 'https://api.openai.com/v1';
    if (baseUrl.endsWith('/chat/completions')) baseUrl = baseUrl.slice(0, -'/chat/completions'.length);
    this.baseUrl = baseUrl;
    this.model = this.config.model ?? 'gpt-4';
    this.temperature = this.config.temperature;
    this.maxTokens = this.config.max_tokens;
    this.fetchImpl = fetchImpl ?? ((url, init) => fetch(url, init) as never);
  }

  static loadConfig(configPath: string | null): LLMConfig {
    let p = configPath;
    if (p === null || p === undefined) {
      if (existsSync('llm.config')) p = 'llm.config';
      else if (existsSync('llm.config.yaml')) p = 'llm.config.yaml';
      else return { enabled: false, api_key: null, base_url: 'https://api.openai.com/v1', model: 'gpt-4', temperature: 0.7, max_tokens: 500 };
    }
    if (!existsSync(p)) {
      const err = new Error(`LLM config file not found: ${p}`);
      err.name = 'FileNotFoundError';
      throw err;
    }
    return (loadYaml(readFileSync(p, 'utf-8')) as LLMConfig) || {};
  }

  isEnabled(): boolean {
    return Boolean(this.config.enabled ?? false);
  }

  async generate(prompt: string, systemPrompt: string | null = null): Promise<string> {
    if (!this.isEnabled()) throw new Error('LLM is not enabled or configured');
    const messages: Array<{ role: string; content: string }> = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: prompt });
    const body: Record<string, unknown> = { model: this.model, messages };
    if (this.temperature !== null && this.temperature !== undefined) body.temperature = this.temperature;
    if (this.maxTokens !== null && this.maxTokens !== undefined) body.max_tokens = this.maxTokens;
    try {
      const res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText ?? ''}: ${await res.text()}`.trim());
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('response has no message content');
      return content.trim();
    } catch (e) {
      throw new Error(`LLM API call failed: ${(e as Error).message}`);
    }
  }

  generateTableDescription(tableName: string, columnNames: string[]): Promise<string> {
    const system = 'You are a data analyst expert. Generate concise, business-friendly descriptions for database tables based on their name and columns.';
    const prompt = `Generate a brief 1-2 sentence description for a database table.

Table Name: ${tableName}
Columns: ${columnNames.join(', ')}

Describe what business entity or concept this table represents and what kind of data it contains.
Only return the description text, no additional formatting or explanation.`;
    return this.generate(prompt, system);
  }

  async generateColumnDescription(tableName: string, columnName: string, columnType: string, dataExpression: string, classification: string): Promise<string> {
    const lower = columnName.toLowerCase();
    if (lower === 'id') return `Unique identifier for ${tableName}`;
    if (lower.endsWith('_id')) return `Foreign key reference to ${lower.slice(0, -3)}`;
    const system = 'You are a data analyst expert. Generate concise, business-friendly descriptions for database columns based on their context.';
    const preview = dataExpression ? dataExpression.slice(0, 200) : 'N/A';
    const prompt = `Generate a brief 1-2 sentence description for a database column.

Table: ${tableName}
Column: ${columnName}
Data Type: ${columnType}
Classification: ${classification}
Generation Logic: ${preview}

Describe what this column represents in business terms. Focus on the business meaning, not technical details.
Only return the description text, no additional formatting or explanation.`;
    return this.generate(prompt, system);
  }

  generateModelDescription(tableNames: string[]): Promise<string> {
    const system = 'You are a data analyst expert. Generate concise descriptions for semantic models based on the tables they contain.';
    const prompt = `Generate a brief 1-2 sentence description for a semantic model.

Tables included: ${tableNames.join(', ')}

Describe what business domain or analytical capability this semantic model provides.
Only return the description text, no additional formatting or explanation.`;
    return this.generate(prompt, system);
  }

  async generateSynonyms(name: string, description: string, count = 3): Promise<string[]> {
    const system = 'You are a data analyst expert. Generate alternative names/phrases that users might use to refer to database fields.';
    const prompt = `Generate ${count} alternative names or phrases for this field.

Field Name: ${name}
Description: ${description}

Provide ${count} common alternative terms that business users might use to refer to this field.
Return only the synonyms as a comma-separated list, no additional text.`;
    const response = await this.generate(prompt, system);
    return response
      .split(',')
      .map((s) => s.trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, ''))
      .filter(Boolean)
      .slice(0, count);
  }
}

/** Copy llm.config.example (shipped with the package) to `outputPath`. */
export function createSampleConfig(outputPath = 'llm.config'): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const example = path.join(here, '..', 'llm.config.example');
  if (!existsSync(example)) {
    const err = new Error(`llm.config.example not found at ${example}. Please ensure llm.config.example exists in the project root.`);
    err.name = 'FileNotFoundError';
    throw err;
  }
  copyFileSync(example, outputPath);
  return outputPath;
}
