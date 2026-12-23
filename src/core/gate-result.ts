import type { GateResult, GateStatus } from './verdict.ts';

const STATUSES: readonly string[] = ['PASS', 'FAIL', 'NEVER_RAN', 'ERROR'];

export type Parsed = { readonly ok: true; readonly value: GateResult } | { readonly ok: false; readonly reason: string };

/**
 * Схема результату воріт (слайди 60-62): текст «PASS» чи код виходу замало.
 * Результат має бути об'єктом з точним gate, status з переліку, sha поточного кандидата й evidence-рядками.
 */
export function parseGateResult(raw: unknown, gate: string, sha: string): Parsed {
  if (raw === null || typeof raw !== 'object') return { ok: false, reason: 'результат не є об\'єктом' };
  const r = raw as Record<string, unknown>;
  if (r.gate !== gate) return { ok: false, reason: `gate: очікувалось ${gate}` };
  if (typeof r.status !== 'string' || !STATUSES.includes(r.status)) return { ok: false, reason: 'status поза переліком' };
  if (r.sha !== sha) return { ok: false, reason: 'sha не збігається з кандидатом' };
  if (!Array.isArray(r.evidence) || !r.evidence.every((e) => typeof e === 'string')) {
    return { ok: false, reason: 'evidence: потрібен масив рядків' };
  }
  if (r.status === 'PASS' && r.evidence.length === 0) return { ok: false, reason: 'PASS без evidence' };
  if (r.status === 'ERROR') {
    if (r.cause !== 'infra' && r.cause !== 'candidate') return { ok: false, reason: 'ERROR без cause (infra | candidate)' };
    return { ok: true, value: { gate, status: 'ERROR', sha, evidence: r.evidence as string[], cause: r.cause } };
  }
  return { ok: true, value: { gate, status: r.status as GateStatus, sha, evidence: r.evidence as string[] } };
}
