import type { Page } from 'playwright-core';
import type { CatalogStateV2, ActionV2 } from '../core/catalog.ts';

export type ElementKind = 'button' | 'input' | 'select' | 'textarea' | 'tab' | 'menuitem' | 'switch' | 'popup';

/** Сирі властивості елемента, зібрані в браузері; з них чиста функція будує селектор і вид. */
export interface RawElement {
  readonly tag: string; readonly role: string | null; readonly type: string | null; readonly testid: string | null; readonly aria: string | null;
  readonly text: string; readonly name: string | null; readonly placeholder: string | null; readonly id: string | null;
  readonly inForm: boolean; readonly hasPopup: boolean; readonly options: readonly string[]; readonly selectedOption: string | null;
}

export interface DiscoveredElement {
  readonly selector: string; readonly kind: ElementKind; readonly label: string;
  /** Кнопка відправлення форми або дія зі словом збереження/видалення: у стани UI не потрапляє, йде в план запису. */
  readonly submit: boolean;
  readonly inputType?: string; readonly options?: readonly string[]; readonly selectedOption?: string;
}

export interface WritePlanRow { readonly routeId: string; readonly selector: string; readonly label: string; readonly reason: 'submit' | 'mutating-label' }

const MUTATING = /видал|delete|remove|зберег|save|submit|відправ|провест|підтверд|confirm|скас|pay|оплат|створ|додат|add|create/i;
const NO_FILL_TYPES = new Set(['password', 'hidden', 'file', 'checkbox', 'radio', 'submit', 'button', 'image', 'reset']);
const q = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const clip = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 60);

/** Селектор за стабільністю: data-testid, aria-label, потім текст (кнопки) або name/placeholder/id (поля без тексту). */
export function selectorOf(e: RawElement): { selector: string; label: string } | null {
  const text = clip(e.text);
  const label = e.aria?.trim() || text || e.placeholder?.trim() || e.name || e.id || '';
  if (e.testid) return { selector: `[data-testid="${q(e.testid)}"]`, label: label || e.testid };
  if (e.aria?.trim()) return { selector: `${e.tag}[aria-label="${q(e.aria.trim())}"]`, label };
  if (text && ['button', 'a'].includes(e.tag)) return { selector: `${e.tag}:text-is("${q(text)}")`, label: text };
  if (text && e.role !== null) return { selector: `[role="${e.role}"]:text-is("${q(text)}")`, label: text };
  if (e.name) return { selector: `${e.tag}[name="${q(e.name)}"]`, label };
  if (e.placeholder) return { selector: `${e.tag}[placeholder="${q(e.placeholder)}"]`, label };
  if (e.id && /^[A-Za-z][\w-]*$/.test(e.id)) return { selector: `#${e.id}`, label };
  return null;
}

function kindOf(e: RawElement): ElementKind | null {
  if (e.role === 'tab') return 'tab';
  if (e.role === 'menuitem') return 'menuitem';
  if (e.role === 'switch') return 'switch';
  if (e.tag === 'select') return 'select';
  if (e.tag === 'textarea') return 'textarea';
  if (e.tag === 'input') return NO_FILL_TYPES.has(e.type ?? 'text') && e.type !== 'submit' ? null : e.type === 'submit' ? 'button' : 'input';
  if (e.tag === 'button' || e.role === 'button') return e.hasPopup ? 'popup' : 'button';
  if (e.hasPopup) return 'popup';
  return null;
}

/** Сирі елементи → відкриті елементи з уніфікованим селектором; дублікати селекторів зливаються, без селектора відкидаються. */
export function toElements(raw: readonly RawElement[]): DiscoveredElement[] {
  const seen = new Set<string>(); const out: DiscoveredElement[] = [];
  for (const e of raw) {
    const kind = kindOf(e); if (kind === null) continue;
    const s = selectorOf(e); if (s === null || seen.has(s.selector)) continue;
    seen.add(s.selector);
    const submit = e.type === 'submit' || ((kind === 'button' || kind === 'popup') && MUTATING.test(s.label));
    out.push({ selector: s.selector, kind, label: s.label, submit, ...(e.type ? { inputType: e.type } : {}),
      ...(kind === 'select' ? { options: e.options, ...(e.selectedOption === null ? {} : { selectedOption: e.selectedOption }) } : {}) });
  }
  return out;
}

export const slug = (label: string): string => label.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';

export interface DraftOptions {
  /** Верхня межа станів на маршрут (3–8 за планом). */
  readonly maxStates?: number;
  /** Значення для текстових полів; береться з даних seed (синтетичні імена). */
  readonly fillValue?: string;
}

/**
 * Чернетка станів маршруту. Ідентифікатор стану без двокрапки: ключ знімка «зріз:стан:ширина» розбирається за нею.
 * Порядок пріоритету: вкладки, фільтри (select, поля), відкриття (меню, поповери, перемикачі).
 */
export function draftStates(els: readonly DiscoveredElement[], o: DraftOptions = {}): { states: CatalogStateV2[]; writes: DiscoveredElement[] } {
  const max = o.maxStates ?? 8; const fillValue = o.fillValue ?? 'Тест';
  const writes = els.filter((e) => e.submit);
  const ui = els.filter((e) => !e.submit);
  const cands: { prefix: string; label: string; actions: ActionV2[] }[] = [];
  for (const e of ui.filter((x) => x.kind === 'tab')) cands.push({ prefix: 'tab', label: e.label, actions: [{ type: 'click', selector: e.selector }] });
  for (const e of ui.filter((x) => x.kind === 'select')) {
    const v = (e.options ?? []).find((x) => x !== '' && x !== e.selectedOption);
    if (v !== undefined) cands.push({ prefix: 'filter', label: e.label, actions: [{ type: 'select', selector: e.selector, value: v }] });
  }
  for (const e of ui.filter((x) => x.kind === 'input' || x.kind === 'textarea')) cands.push({ prefix: 'filter', label: e.label, actions: [{ type: 'fill', selector: e.selector, value: fillValue }] });
  for (const e of ui.filter((x) => ['button', 'popup', 'menuitem', 'switch'].includes(x.kind))) cands.push({ prefix: 'open', label: e.label, actions: [{ type: 'click', selector: e.selector }] });
  const used = new Set<string>(); const states: CatalogStateV2[] = [];
  for (const c of cands) {
    if (states.length >= max) break;
    let id = `${c.prefix}-${slug(c.label)}`; let n = 2;
    while (used.has(id)) id = `${c.prefix}-${slug(c.label)}-${n++}`;
    used.add(id); states.push({ id, actions: c.actions });
  }
  return { states, writes };
}

const COLLECT_JS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return (r.width > 0 && r.height > 0) && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const sel = 'button,input,select,textarea,[role=tab],[role=menuitem],[role=switch],[role=button],[aria-haspopup]';
  return Array.from(document.querySelectorAll(sel)).filter(vis).map((el) => ({
    tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), type: el.getAttribute('type') || (el.tagName === 'BUTTON' ? (el.closest('form') ? 'submit' : 'button') : null),
    testid: el.getAttribute('data-testid'), aria: el.getAttribute('aria-label'), text: (el.innerText || '').trim(),
    name: el.getAttribute('name'), placeholder: el.getAttribute('placeholder'), id: el.id || null,
    inForm: !!el.closest('form'), hasPopup: el.hasAttribute('aria-haspopup') && el.getAttribute('aria-haspopup') !== 'false',
    options: el.tagName === 'SELECT' ? Array.from(el.options).map((o) => o.value) : [],
    selectedOption: el.tagName === 'SELECT' ? el.value : null,
  }));
})()`;

/** Знімає список елементів сторінки (лише читання: сторінка відкривається, нічого не натискається). */
export async function collectRaw(page: Page): Promise<RawElement[]> {
  return (await page.evaluate(COLLECT_JS)) as RawElement[];
}
