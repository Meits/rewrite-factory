import type { AgentUsage } from '../ports/code-agent.ts';

/** Витяг обліку з виводу `claude -p --output-format stream-json`: останній рядок type=result. Нерозбірні рядки ігноруються. */
export function parseStreamUsage(output: string): AgentUsage & { readonly isError: boolean; readonly resultText: string } {
  let result: Record<string, unknown> | undefined;
  for (const line of output.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      if (o.type === 'result') result = o;
    } catch {
      /* пропускаємо */
    }
  }
  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const usage = (result?.usage ?? {}) as Record<string, unknown>;
  return {
    costUsd: num(result?.total_cost_usd),
    turns: num(result?.num_turns),
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    cacheReadTokens: num(usage.cache_read_input_tokens),
    durationMs: num(result?.duration_ms),
    isError: result?.is_error === true,
    resultText: typeof result?.result === 'string' ? result.result : '',
  };
}
