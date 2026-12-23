import type { Verdict } from './verdict.ts';

export type SliceStatus =
  | 'todo' | 'in-progress' | 'candidate' | 'gating'
  | 'ACCEPTED' | 'REJECTED' | 'NOT_EARNED' | 'blocked' | 'parked' | 'STALE';

export interface SliceState {
  readonly status: SliceStatus;
  readonly rounds: number; // скільки кіл гейтингу вже було
  /** Скільки INFRA_ERROR поспіль; з'являється лише після першого збою фабрики. */
  readonly infraStreak?: number;
}

export const MAX_ROUNDS = 3;
/** v4: сторінка має два раунди (Sonnet, далі Opus); третього немає, бо час прогону обмежений стіною. */
export const MAX_ROUNDS_PAGE_V4 = 2;
/** Рецензія коду (G9) знаходить нові дрібні зауваження щоразу; поки це єдине, що не пройшло, одиниці дозволено більше кіл. */
export const MAX_REVIEW_ROUNDS = 6;
/** Стільки збоїв фабрики поспіль зупиняють прогін з причиною «фабрика»: одиниця при цьому не стає blocked. */
export const MAX_INFRA_STREAK = 3;

export const newSlice = (): SliceState => ({ status: 'todo', rounds: 0 });

export type SliceEvent =
  | { readonly type: 'start' }
  | { readonly type: 'submit' }
  | { readonly type: 'gate_start' }
  | { readonly type: 'verdict'; readonly verdict: Verdict; readonly reviewOnly?: boolean }
  | { readonly type: 'void' }  // оцінка не відбулась через збій фабрики
  | { readonly type: 'retry' }
  | { readonly type: 'invalidate' } // змінився каркас чи залежний зріз
  /** v4: стіна по часу; одиниця паркується з будь-якого незавершеного стану, її код лишається в копії. */
  | { readonly type: 'park' }
  /** v4: запаркована сторінка повертається в роботу для кола виправлень після INTEGRATION. */
  | { readonly type: 'revive' };

export interface TransitionOpts {
  /** Скільки раундів до остаточної відмови; без поля MAX_ROUNDS. */
  readonly maxRounds?: number;
  /** Остаточна відмова стає `parked` (прогін іде далі), а не `blocked` (потрібна людина). */
  readonly parkInsteadOfBlock?: boolean;
}

/** Максимум 3 кола, далі blocked з доказом і рух далі (reference-parity п.3). */
export const transitionSlice = (s: SliceState, e: SliceEvent): SliceState => transitionSliceWith(s, e, {});

/** Те саме з параметрами режиму (v4: два раунди й `parked`); без параметрів збігається з transitionSlice. */
export function transitionSliceWith(s: SliceState, e: SliceEvent, opts: TransitionOpts): SliceState {
  switch (e.type) {
    case 'start':
      if (s.status === 'todo' || s.status === 'STALE') return { ...s, status: 'in-progress' };
      break;
    case 'submit':
      if (s.status === 'in-progress') return { ...s, status: 'candidate' };
      break;
    case 'gate_start':
      if (s.status === 'candidate') return { status: 'gating', rounds: s.rounds + 1, ...(s.infraStreak === undefined ? {} : { infraStreak: s.infraStreak }) };
      break;
    case 'verdict':
      if (s.status === 'gating') {
        if (e.verdict === 'INFRA_ERROR') return transitionSliceWith(s, { type: 'void' }, opts);
        const { infraStreak: _reset, ...rest } = s;
        if (e.verdict === 'ACCEPTED') return { ...rest, status: 'ACCEPTED' };
        if (s.rounds >= (e.reviewOnly === true ? MAX_REVIEW_ROUNDS : (opts.maxRounds ?? MAX_ROUNDS))) return { ...rest, status: opts.parkInsteadOfBlock === true ? 'parked' : 'blocked' };
        return { ...rest, status: e.verdict };
      }
      break;
    case 'void':
      // Раунд не спожито: кандидат лишається на перевірку, лічильник кіл повертається.
      if (s.status === 'gating') return { status: 'candidate', rounds: s.rounds - 1, infraStreak: (s.infraStreak ?? 0) + 1 };
      break;
    case 'retry':
      if (s.status === 'REJECTED' || s.status === 'NOT_EARNED') return { ...s, status: 'in-progress' };
      break;
    case 'invalidate':
      if (s.status === 'ACCEPTED') return { ...s, status: 'STALE' };
      break;
    case 'park':
      if (s.status !== 'ACCEPTED' && s.status !== 'blocked' && s.status !== 'parked') return { ...s, status: 'parked' };
      break;
    case 'revive':
      if (s.status === 'parked') return { ...s, status: 'in-progress' };
      break;
  }
  throw new Error(`незаконний перехід зрізу: ${s.status} + ${e.type}`);
}

/** Фабрика, а не одиниця, винна, коли збоїв інфраструктури поспіль набралось ліміт. */
export const isFactoryFault = (s: SliceState): boolean => (s.infraStreak ?? 0) >= MAX_INFRA_STREAK;
