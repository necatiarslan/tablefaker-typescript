import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LLMClient, createSampleConfig } from '../src/llmClient.js';
import { tmpDir, writeFile } from './helpers.js';

const cwd = process.cwd();
afterEach(() => process.chdir(cwd));

describe('LLMClient', () => {
  it('defaults when no config file exists', () => {
    process.chdir(tmpDir());
    const c = new LLMClient();
    expect(c.isEnabled()).toBe(false);
    expect(c.baseUrl).toBe('https://api.openai.com/v1');
    expect(c.model).toBe('gpt-4');
  });

  it('missing explicit path raises', () => {
    expect(() => new LLMClient(join(tmpDir(), 'missing.yaml'))).toThrow(/not found/);
  });

  it('normalizes base_url', () => {
    const p = writeFile(tmpDir(), 'llm.config', 'enabled: true\napi_key: abc\nbase_url: http://localhost:4000/openai/v1/chat/completions\nmodel: test-model\n');
    const c = new LLMClient(p);
    expect(c.isEnabled()).toBe(true);
    expect(c.baseUrl).toBe('http://localhost:4000/openai/v1');
    expect(c.model).toBe('test-model');
  });

  it('generate rejects when disabled', async () => {
    const p = writeFile(tmpDir(), 'llm.config', 'enabled: false\napi_key: abc\n');
    await expect(new LLMClient(p).generate('hello')).rejects.toThrow(/not enabled/);
  });

  it('builds the request without null optionals', async () => {
    const p = writeFile(tmpDir(), 'llm.config', 'enabled: true\napi_key: abc\nbase_url: https://api.openai.com/v1\nmodel: my-model\ntemperature:\nmax_tokens:\n');
    let captured: { url: string; body: any; headers: Record<string, string> } | null = null;
    const c = new LLMClient(p, async (url, init) => {
      captured = { url, body: JSON.parse(init.body), headers: init.headers };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: ' ok  ' } }] }), text: async () => '' } as never;
    });
    expect(await c.generate('prompt', 'sys')).toBe('ok');
    expect(captured!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(captured!.headers.Authorization).toBe('Bearer abc');
    expect(captured!.body.model).toBe('my-model');
    expect(captured!.body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'prompt' },
    ]);
    expect('temperature' in captured!.body).toBe(false);
    expect('max_tokens' in captured!.body).toBe(false);
  });

  it('wraps API failures', async () => {
    const p = writeFile(tmpDir(), 'llm.config', 'enabled: true\n');
    const c = new LLMClient(p, async () => ({ ok: false, status: 500, statusText: 'err', json: async () => ({}), text: async () => 'bad' }) as never);
    await expect(c.generate('x')).rejects.toThrow(/LLM API call failed/);
  });

  it('column description shortcuts for id fields', async () => {
    const c = new LLMClient(writeFile(tmpDir(), 'llm.config', 'enabled: false'));
    expect(await c.generateColumnDescription('orders', 'id', 'int64', '', 'dimension')).toBe('Unique identifier for orders');
    expect(await c.generateColumnDescription('orders', 'customer_id', 'int64', '', 'dimension')).toBe('Foreign key reference to customer');
  });

  it('createSampleConfig copies the example', () => {
    const out = join(tmpDir(), 'llm.config');
    expect(createSampleConfig(out)).toBe(out);
    const content = readFileSync(out, 'utf-8');
    expect(content).toContain('enabled:');
    expect(content).toContain('base_url:');
  });
});
