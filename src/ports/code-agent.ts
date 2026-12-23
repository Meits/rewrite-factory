export interface AgentRequest {
  readonly prompt: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Викликається на кожну порцію виводу агента: за нею драйвер відрізняє довгу роботу від зависання. */
  readonly onActivity?: () => void;
}

export interface AgentUsage {
  readonly costUsd: number | null;
  readonly turns: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly durationMs: number | null;
}

export interface AgentResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly transcriptPath: string;
  readonly usage: AgentUsage;
}

export interface CodeAgent {
  run(request: AgentRequest): Promise<AgentResult>;
}
