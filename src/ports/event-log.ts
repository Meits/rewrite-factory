export interface FactoryEvent {
  readonly runId: string;
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

export interface EventLog {
  append(event: FactoryEvent): Promise<void>;
}
