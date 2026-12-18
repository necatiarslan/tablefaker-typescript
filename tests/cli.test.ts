import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Record<string, unknown[]> = {};
vi.mock('../src/semanticModelMetrics.js', () => ({
  generateModelMetrics: async (...a: unknown[]) => {
    calls.metrics = a;
    return 'metrics.yml';
  },
}));
vi.mock('../src/relationships.js', () => ({
  generateRelationships: (...a: unknown[]) => {
    calls.relationships = a;
    return 'rels.yml';
  },
}));
vi.mock('../src/semanticView.js', () => ({
  generateSemanticView: async (...a: unknown[]) => {
    calls.semantic = a;
    return 'sv.yml';
  },
}));
vi.mock('../src/tablefaker.js', () => ({
  toTarget: (...a: unknown[]) => {
    calls.toTarget = a;
    return {};
  },
}));

const { main } = await import('../src/cli.js');

async function run(argv: string[]) {
  const out: string[] = [];
  const code = await main(argv, (s) => out.push(s));
  return { code, out: out.join('\n') };
}

beforeEach(() => {
  for (const k of Object.keys(calls)) delete calls[k];
});

describe('cli', () => {
  it('prints a hint when --config is missing', async () => {
    const { out } = await run([]);
    expect(out).toContain('Missing --config parameter');
    expect(out).toContain('--generate-metrics does not require --config');
  });

  it('dispatches --generate-metrics', async () => {
    const { out } = await run(['--generate-metrics', 'semantic.yml', '--llm-config', 'llm.yaml', '--num-metrics', '7', '--target', 'out']);
    expect(calls.metrics).toEqual(['semantic.yml', 'llm.yaml', 7, 'out']);
    expect(out).toContain('Generated 7 business metrics written to metrics.yml');
  });

  it('dispatches --relationships', async () => {
    const { out } = await run(['--config', 'cfg.yaml', '--relationships', '--target', 'out']);
    expect(calls.relationships).toEqual(['cfg.yaml', 'out']);
    expect(out).toContain('Relationships written to rels.yml');
  });

  it('dispatches --semantic-view', async () => {
    const { out } = await run(['--config', 'cfg.yaml', '--semantic-view', '--llm-config', 'llm.yaml']);
    expect(calls.semantic).toEqual(['cfg.yaml', '.', 'llm.yaml']);
    expect(out).toContain('Semantic view written to sv.yml');
  });

  it('defaults to data generation', async () => {
    await run(['--config', 'cfg.yaml', '--seed', '123', '--infer-attrs', 'true']);
    expect(calls.toTarget).toEqual(['csv', 'cfg.yaml', '.', null, { seed: 123, inferAttrs: 'true' }]);
  });

  it('rejects bad arguments with exit code 2', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await run(['--seed', 'abc'])).code).toBe(2);
    expect((await run(['--infer-attrs', 'maybe'])).code).toBe(2);
    expect((await run(['--bogus'])).code).toBe(2);
    err.mockRestore();
  });

  it('prints help', async () => {
    const { out, code } = await run(['--help']);
    expect(code).toBe(0);
    expect(out).toContain('usage: tablefaker');
  });
});
