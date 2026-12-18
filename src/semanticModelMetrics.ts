/** LLM-generated model-level business metrics (port of tablefaker/semantic_model_metrics.py). */
import { readFileSync, writeFileSync } from 'node:fs';
import { dumpYaml, loadYaml } from './config.js';
import { LLMClient } from './llmClient.js';
import { _outputPath } from './relationships.js';

type Dict = Record<string, any>;

const stripChars = (s: string, chars: string) => {
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
};
const str = (v: unknown) => (v === null || v === undefined ? 'None' : String(v));

export async function generateModelMetrics(
  semanticViewPath: string,
  llmConfigPath: string | null = null,
  numMetrics = 10,
  targetFilePath: string | null = null,
  llmClient?: LLMClient,
): Promise<string> {
  const llm = llmClient ?? new LLMClient(llmConfigPath);
  if (!llm.isEnabled()) {
    throw new Error('LLM is not enabled. Please configure llm.config with enabled: true and proper API credentials to generate metrics.');
  }
  const view = loadYaml(readFileSync(semanticViewPath, 'utf-8')) ?? {};
  const summary = analyzeSemanticModel(view);
  const metrics = await generateMetricsWithLlm(summary, llm, numMetrics);
  const out = _outputPath(semanticViewPath, targetFilePath, '_generated_metrics.yml', 'generated_metrics.yml');
  writeFileSync(out, dumpYaml({ metrics, comments: `Generated ${metrics.length} business metrics using LLM analysis of the semantic model` }), 'utf-8');
  return out;
}

export function analyzeSemanticModel(view: Dict): Dict {
  const summary: Dict = { model_name: view.name ?? 'unknown', model_description: view.description ?? '', tables: {}, relationships: [] };
  for (const t of view.tables ?? []) {
    summary.tables[t.name] = {
      description: t.description ?? '',
      dimensions: (t.dimensions ?? []).map((d: Dict) => ({ name: d.name, description: d.description ?? '', data_type: d.data_type })),
      time_dimensions: (t.time_dimensions ?? []).map((d: Dict) => ({ name: d.name, description: d.description ?? '', data_type: d.data_type })),
      facts: (t.facts ?? []).map((f: Dict) => ({ name: f.name, description: f.description ?? '', data_type: f.data_type, expr: f.expr })),
      metrics: (t.metrics ?? []).map((m: Dict) => ({ name: m.name, description: m.description ?? '', expr: m.expr })),
    };
  }
  for (const r of view.relationships ?? []) {
    summary.relationships.push({ name: r.name, left_table: r.left_table, right_table: r.right_table, relationship_type: r.relationship_type });
  }
  let industry = view.industry || view.domain || '';
  if (!industry) {
    const parts = [summary.model_name, summary.model_description];
    for (const t of view.tables ?? []) parts.push(t.name ?? '', t.description ?? '');
    const text = parts.join(' ').toLowerCase();
    if (['hotel', 'reservation', 'room', 'booking', 'occupancy', 'adr', 'revpar', 'rooms_sold', 'rooms_available'].some((k) => text.includes(k))) industry = 'Hospitality';
  }
  summary.industry = industry;
  return summary;
}

export async function generateMetricsWithLlm(summary: Dict, llm: LLMClient, numMetrics: number): Promise<Dict[]> {
  const all: Dict[] = [];
  const industry = await detectIndustryWithLlm(summary, llm);
  summary.industry = industry;
  const kpis = await generateIndustryKpisWithLlm(summary, llm);
  all.push(...kpis);
  const simple = await generateSimpleMetricsWithLlm(summary, llm, Math.floor(numMetrics / 2));
  all.push(...simple);
  const advanced = await generateAdvancedMetricsWithLlm(summary, llm, kpis, simple, numMetrics - all.length);
  all.push(...advanced);
  return validateAndEnhanceMetrics(all, summary).slice(0, Math.max(0, numMetrics));
}

async function detectIndustryWithLlm(summary: Dict, llm: LLMClient): Promise<string> {
  const system = "You are an industry classification expert. Based on a semantic model's name and description, identify the specific industry or business domain.";
  const prompt = `Identify the industry/business domain for this semantic model:

Model Name: ${summary.model_name ?? ''}
Model Description: ${summary.model_description ?? ''}

Return ONLY the industry name (e.g., "Hospitality", "Retail", "Healthcare", "Finance", "E-commerce", etc.).
Be specific and use standard industry terminology. Return just the industry name, nothing else.`;
  try {
    const r = (await llm.generate(prompt, system)).trim();
    return stripChars(r, `"'`).split('\n')[0].trim();
  } catch (e) {
    console.log(`Warning: Failed to detect industry: ${(e as Error).message}`);
    return '';
  }
}

async function generateIndustryKpisWithLlm(summary: Dict, llm: LLMClient): Promise<Dict[]> {
  const industry = summary.industry ?? '';
  if (!industry) return [];
  const system = `You are a business metrics expert. Generate industry-standard KPIs that are universally recognized for the given industry.
These should be the TOP metrics that every professional in this industry would expect to see.

CRITICAL CONSTRAINTS:
- Return metrics in abstract form (metric name and description only)
- Do NOT include expressions yet (we'll map to actual data later)
- Use standard industry terminology
- Focus on the  most critical KPIs for this industry`;
  const prompt = `List the key industry-standard metrics for the ${industry} industry.
    
    Return ONLY a YAML list in this format (ensure all description strings are double-quoted):
    \`\`\`yaml
    - name: metric_name
      description: "Clear business description of what this metric measures"
    \`\`\`
    
    Ensure all description strings are double-quoted. Include only the most critical metrics that every ${industry} business tracks.`;
  try {
    return parseMetricsFromResponse(await llm.generate(prompt, system));
  } catch (e) {
    console.log(`Warning: Failed to generate industry KPIs: ${(e as Error).message}`);
    return [];
  }
}

async function generateSimpleMetricsWithLlm(summary: Dict, llm: LLMClient, count: number): Promise<Dict[]> {
  const context = buildSimpleMetricsContext(summary);
  const system = `You are a data analyst. Generate simple aggregate metrics from available data.

CRITICAL CONSTRAINTS:
- Metric expressions can ONLY contain single aggregate functions (SUM, AVG, COUNT, MAX, MIN)
- Reference logical columns using qualified names: table_name.column_name
- NO complex calculations, ratios, or multiple aggregates
- NO SELECT, FROM, JOIN, or WHERE clauses

Valid Examples:
✓ SUM(invoice.total)
✓ AVG(reservation.stay_length)
✓ COUNT(DISTINCT customer.customer_id)

Invalid Examples:
✗ SUM(a.x) / SUM(b.y)  (too complex, multiple aggregates)
✗ SELECT SUM(x) FROM table`;
  const prompt = `Generate ${count} simple aggregate metrics from this data:
    
    ${context}
    
    For each fact column, create appropriate simple metrics:
    - SUM for monetary amounts, quantities, counts
    - AVG for rates, durations, measurements
    - COUNT for record counts
    
    Return YAML in this format (ensure all description strings are double-quoted):
    \`\`\`yaml
    - name: metric_name
      description: "Description"
      expr: Single aggregate expression (e.g., SUM(table.column))
    \`\`\`
    
    Ensure all description strings are double-quoted.`;
  try {
    return parseMetricsFromResponse(await llm.generate(prompt, system));
  } catch (e) {
    console.log(`Warning: Failed to generate simple metrics: ${(e as Error).message}`);
    return [];
  }
}

async function generateAdvancedMetricsWithLlm(summary: Dict, llm: LLMClient, kpis: Dict[], simple: Dict[], count: number): Promise<Dict[]> {
  const context = buildMetricsContext(summary);
  const simpleRef = simple
    .filter((m) => m && m.expr)
    .map((m) => `- ${str(m.name)}: ${m.expr ?? ''}`)
    .join('\n');
  const kpiRef = kpis.map((k) => `- ${str(k?.name)}: ${k?.description ?? ''}`).join('\n');
  const system = `You are a business intelligence expert. Create advanced calculated metrics by:
1. Implementing industry-standard KPIs using available data
2. Combining simple metrics into ratios, percentages, and derived values

CRITICAL CONSTRAINTS:
- Use ONLY aggregate expressions (SUM, AVG, COUNT, etc.) - combine multiple aggregates if needed
- Reference logical columns using qualified names: table_name.column_name
- Use NULLIF for division to avoid divide-by-zero errors
- NO SELECT, FROM, JOIN, or WHERE clauses

Valid Examples:
✓ SUM(invoice.total) / NULLIF(COUNT(DISTINCT reservation.reservation_id), 0)
✓ SUM(reservation.room_rate * reservation.stay_length) / NULLIF(SUM(reservation.stay_length), 0)`;
  const prompt = `Generate ${count} advanced calculated metrics.
    
    PRIORITY 1: Implement these industry-standard KPIs using the available data:
    ${kpiRef}
    
    PRIORITY 2: Create additional calculated metrics by combining data intelligently.
    
    Available data model:
    ${context}
    
    Available simple metrics for reference:
    ${simpleRef}
    
    Generate expressions that:
    1. Map industry KPIs to actual columns (e.g., ADR = room revenue / room nights)
    2. Create meaningful ratios and percentages
    3. Combine aggregates intelligently
    4. Use NULLIF to handle division safely
    
    Return YAML in this format (ensure all description strings are double-quoted):
    \`\`\`yaml
    - name: metric_name
      description: "Clear business description"
      expr: Aggregate expression using table.column references
    \`\`\`
    
    Ensure all description strings are double-quoted.`;
  try {
    return parseMetricsFromResponse(await llm.generate(prompt, system));
  } catch (e) {
    console.log(`Warning: Failed to generate advanced metrics: ${(e as Error).message}`);
    return [];
  }
}

export function buildSimpleMetricsContext(summary: Dict): string {
  const parts: string[] = [];
  for (const [name, info] of Object.entries<Dict>(summary.tables ?? {})) {
    if (info.facts?.length) {
      parts.push(`\n${name}:`, '  Facts:');
      for (const f of info.facts) parts.push(`    - ${str(f.name)} (${str(f.data_type)}): ${String(f.description ?? '').slice(0, 100)}`);
    }
  }
  return parts.join('\n');
}

export function buildMetricsContext(summary: Dict): string {
  const parts: string[] = [`Model: ${summary.model_name ?? ''}`, `Description: ${summary.model_description ?? ''}`];
  if (summary.industry) parts.push(`Industry: ${summary.industry}`);
  parts.push('', 'Available Tables and Facts:');
  for (const [name, info] of Object.entries<Dict>(summary.tables ?? {})) {
    parts.push(`\n${name}:`, `  Description: ${String(info.description ?? '').slice(0, 200)}`);
    if (info.facts?.length) {
      parts.push('  Facts:');
      for (const f of info.facts) parts.push(`    - ${str(f.name)} (${str(f.data_type)}): ${String(f.description ?? '').slice(0, 100)}`);
    }
    if (info.time_dimensions?.length) {
      parts.push('  Time Dimensions:');
      for (const t of info.time_dimensions) parts.push(`    - ${str(t.name)}`);
    }
  }
  if (summary.relationships?.length) {
    parts.push('\nRelationships:');
    for (const r of summary.relationships) parts.push(`  - ${str(r.left_table)} -> ${str(r.right_table)} (${str(r.relationship_type)})`);
  }
  return parts.join('\n');
}

export function parseMetricsFromResponse(response: string): Dict[] {
  let content: string;
  if (response.includes('```yaml')) {
    const start = response.indexOf('```yaml') + 7;
    const end = response.indexOf('```', start);
    content = (end === -1 ? response.slice(start, -1) : response.slice(start, end)).trim();
  } else if (response.includes('```')) {
    const start = response.indexOf('```') + 3;
    const end = response.indexOf('```', start);
    content = (end === -1 ? response.slice(start, -1) : response.slice(start, end)).trim();
  } else content = response.trim();

  const tryLoad = (c: string): Dict[] | null => {
    try {
      const m = loadYaml(c);
      if (Array.isArray(m)) return m;
      if (m && typeof m === 'object' && 'metrics' in m) return (m as Dict).metrics;
      return m ? [m] : [];
    } catch {
      return null;
    }
  };
  let parsed = tryLoad(content);
  if (parsed !== null) return parsed;
  console.log('Warning: Failed to parse LLM response as YAML, attempting sanitizer fallback.');
  const lines = content.split(/\r?\n/);
  const sanitized = lines.map((line) => {
    const m = /^(\s*description:\s*)(.+)$/i.exec(line);
    if (!m) return line;
    const val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) return line;
    return `${m[1]}"${val.replace(/"/g, '\\"')}"`;
  });
  parsed = tryLoad(sanitized.join('\n'));
  if (parsed !== null) return parsed;
  const out: Dict[] = [];
  let cur: Dict = {};
  for (const line of sanitized) {
    const s = line.trim();
    if (s.startsWith('- name:')) {
      if (Object.keys(cur).length) out.push(cur);
      cur = { name: stripChars(stripChars(s.slice('- name:'.length).trim(), '"'), "'") };
    } else if (s.startsWith('description:')) {
      cur.description = stripChars(stripChars(s.slice('description:'.length).trim(), '"'), "'");
    } else if (s.startsWith('expr:')) {
      cur.expr = s.slice('expr:'.length).trim();
    }
  }
  if (Object.keys(cur).length) out.push(cur);
  return out;
}

export function validateAndEnhanceMetrics(metrics: unknown[], _summary: Dict): Dict[] {
  const out: Dict[] = [];
  for (const m of metrics) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const metric = m as Dict;
    if (!('name' in metric) || !('expr' in metric)) continue;
    const v: Dict = { name: metric.name, description: metric.description ?? `Business metric: ${metric.name}`, expr: metric.expr };
    if (!('synonyms' in metric)) {
      const parts = String(metric.name).replace(/_/g, ' ').split(/\s+/).filter(Boolean);
      if (parts.length > 1) v.synonyms = [[...parts.slice(1), parts[0]].join(' ')];
    }
    if (!('access_modifier' in metric)) v.access_modifier = 'public_access';
    out.push(v);
  }
  return out;
}

export function generateFallbackMetrics(summary: Dict): Dict[] {
  const metrics: Dict[] = [];
  for (const [table, info] of Object.entries<Dict>(summary.tables ?? {})) {
    for (const fact of info.facts ?? []) {
      const n = fact.name as string;
      if (['amount', 'total', 'revenue', 'cost', 'price'].some((k) => n.toLowerCase().includes(k))) {
        metrics.push({ name: `total_${n}`, description: `Sum of ${n} across all ${table} records`, expr: `SUM(${table}.${n})` });
      }
      if (metrics.length < 3) metrics.push({ name: `${table}_count`, description: `Total number of ${table} records`, expr: `COUNT(${table}.*)` });
    }
  }
  return metrics.slice(0, 5);
}
