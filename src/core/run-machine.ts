export type RunState =
  | 'INIT' | 'CAPTURING' | 'CATALOG_REVIEW' | 'SPEC_FROZEN' | 'SCAFFOLD'
  | 'SLICES' | 'INTEGRATION' | 'HOLDOUT' | 'RELEASE_REVIEW' | 'DONE' | 'STOPPED';

const NEXT: Readonly<Record<string, RunState>> = {
  INIT: 'CAPTURING',
  CAPTURING: 'CATALOG_REVIEW',
  CATALOG_REVIEW: 'SPEC_FROZEN', // лише після підтвердження людини
  SPEC_FROZEN: 'SCAFFOLD',
  SCAFFOLD: 'SLICES',
  SLICES: 'INTEGRATION',
  INTEGRATION: 'HOLDOUT',
  HOLDOUT: 'RELEASE_REVIEW',
  RELEASE_REVIEW: 'DONE', // лише з ReleasePermit для SHA
};

export const HUMAN_STATES: readonly RunState[] = ['CATALOG_REVIEW', 'RELEASE_REVIEW'];

export type RunEvent =
  | { readonly type: 'advance'; readonly humanApproved?: boolean }
  | { readonly type: 'stop' };

/** Єдине місце зміни стану Run (3.1). Стани людини рухаються лише з humanApproved=true. Незаконний перехід = помилка. */
export function transitionRun(state: RunState, event: RunEvent): RunState {
  if (event.type === 'stop') {
    if (state === 'DONE' || state === 'STOPPED') throw new Error(`stop неможливий зі стану ${state}`);
    return 'STOPPED';
  }
  const next = NEXT[state];
  if (next === undefined) throw new Error(`незаконний перехід: ${state} + advance`);
  if (HUMAN_STATES.includes(state) && event.humanApproved !== true) {
    throw new Error(`${state}: потрібне підтвердження людини (WAIT_FOR_HUMAN)`);
  }
  return next;
}
