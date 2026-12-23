import { chromium, type Browser, type Page } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import type { Catalog, ActionV2, CatalogStateV2 } from '../core/catalog.ts';
import type { Skeleton, TraceStep } from '../core/skeleton.ts';

const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** RenderProfile: один браузер, одна ОС, фіксовані локаль/час/масштаб, без анімацій. Умова порога 0. */
export const RENDER_PROFILE = {
  deviceScaleFactor: 1, locale: 'uk-UA', timezoneId: 'UTC', colorScheme: 'light' as const, reducedMotion: 'reduce' as const, height: 800,
};
/** Ledger недетермінізму: вільні таймери каруселей (setInterval) і rAF-цикли глушаться до завантаження сторінки; свій rAF лишається для settle(). */
const FREEZE_INTERVALS_JS = `(() => { window.__rf_raf = window.requestAnimationFrame.bind(window); window.setInterval = () => 0; })();`;
const FREEZE_RAF_JS = `(() => { window.requestAnimationFrame = () => 0; })();`;
const FREEZE_CSS = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}';

/** Правило «еталон лише читається»: дії з текстом деструктивних слів заборонені до виконання. */
const FORBIDDEN_LABEL = /видал|delete|remove|зберег|save|submit|відправ|провест|підтверд|confirm|скас|cancel order|pay|оплат/i;
export function assertReadOnlyLabel(label: string): void {
  if (FORBIDDEN_LABEL.test(label)) throw new Error(`read-only reference: заборонена дія «${label.slice(0, 40)}»`);
}

const BASE_ARGS = ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb'];
const execFileP = promisify(execFile);

/** Playwright не віддає pid Chrome при launch(); унікальний невідомий прапорець у командному рядку дає змогу знайти й убити процес. */
export interface TrackedBrowser { readonly browser: Browser; readonly marker: string; kill(): Promise<number> }

export async function killByMarker(marker: string): Promise<number> {
  const { stdout } = await execFileP('ps', ['-axo', 'pid=,command='], { maxBuffer: 64 * 1024 * 1024 });
  let n = 0;
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m === null || !m[2]!.includes(marker) || Number(m[1]) === process.pid) continue;
    try { process.kill(Number(m[1]), 'SIGKILL'); n++; } catch { /* вже завершився */ }
  }
  return n;
}

export async function launchTracked(): Promise<TrackedBrowser> {
  const marker = `--rf-track=${randomUUID()}`;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: [...BASE_ARGS, marker] });
  return { browser, marker, kill: () => killByMarker(marker) };
}

export async function launch(): Promise<Browser> {
  return chromium.launch({ executablePath: CHROME, headless: true, args: BASE_ARGS });
}

async function skeleton(page: Page): Promise<Skeleton> {
  return page.evaluate(() => {
    const STY = ['color', 'backgroundColor', 'fontSize', 'fontWeight', 'fontFamily', 'display', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginBottom', 'borderTopWidth', 'borderRadius', 'textAlign'];
    const keyOf = (el: Element): string => {
      const parts: string[] = [];
      for (let e: Element | null = el; e && e !== document.documentElement; e = e.parentElement) {
        let n = 1;
        for (let s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) n++;
        parts.unshift(`${e.tagName.toLowerCase()}:${n}`);
      }
      return parts.join('>');
    };
    const r2 = (v: number) => Math.round(v * 100) / 100;
    const els: any[] = [];
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style') continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => (n.textContent ?? '').trim()).filter(Boolean).join(' ');
      const styles: Record<string, string> = {};
      for (const k of STY) styles[k] = (cs as any)[k];
      els.push({ key: keyOf(el), tag, text, x: r2(r.x + scrollX), y: r2(r.y + scrollY), w: r2(r.width), h: r2(r.height), styles });
    }
    return { pageHeight: Math.round(document.body.getBoundingClientRect().height * 100) / 100, els }; // висота вмісту, а не вікна: коротка сторінка не маскує +23 %
  });
}

export async function act(page: Page, a: ActionV2, readOnly: boolean): Promise<string> {
  if (a.type === 'press') { await page.keyboard.press(a.key); return `press ${a.key}`; }
  const loc = page.locator(a.selector).first();
  if (!(await loc.isVisible())) throw new Error(`елемент не видно: ${a.selector}`);
  // Введення значення в поле мережі не торкається (не-GET блокується окремо), тож перевірка підпису лише для кліку.
  if (a.type === 'fill') { await loc.fill(a.value); return `fill ${a.selector}=${a.value}`; }
  if (a.type === 'select') { await loc.selectOption(a.value); return `select ${a.selector}=${a.value}`; }
  if (readOnly) assertReadOnlyLabel((await loc.innerText().catch(() => '')) + ' ' + ((await loc.getAttribute('aria-label')) ?? ''));
  if (a.type === 'click') await loc.click(); else await loc.hover();
  return `${a.type} ${a.selector}`;
}

/** page.evaluate не має власного таймауту: без цього один завислий крок блокує весь прогін (verification.md п.8). */
function within<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`TIMEOUT ${label} ${ms} мс`)), ms); })]).finally(() => clearTimeout(t));
}

/** Закриття Chrome інколи не повертається ніколи: знімки вже на диску, тож оцінка не має чекати його вічно. */
async function closeQuietly(x: { close(): Promise<unknown> }): Promise<void> {
  await within(x.close(), 20_000, 'close').catch(() => undefined);
}

/** Lazy-вміст і ледачі віджети: прокрутка до низу й назад, потім decode усіх зображень. Однаково для еталона і кандидата. */
async function primeLazy(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const step = Math.max(200, window.innerHeight - 100);
    for (let y = 0; y < document.body.scrollHeight; y += step) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); }
    window.scrollTo(0, 0);
    await Promise.all(Array.from(document.images).map((i) => i.decode().catch(() => undefined)));
  });
}

/** document.fonts.ready спрацьовує, коли нічого не вантажиться ЗАРАЗ: частина шрифту (unicode-range, кирилиця) може почати вантажитись пізніше. Чекаємо тиші. */
async function fontsStable(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const fonts = (document as any).fonts; await fonts?.ready;
    let quiet = 0; const t0 = Date.now();
    while (quiet < 3 && Date.now() - t0 < 8000) { const loading = Array.from(fonts ?? []).some((f: any) => f.status === 'loading'); quiet = loading ? 0 : quiet + 1; await new Promise((r) => setTimeout(r, 100)); }
    await fonts?.ready;
  });
}

/** Стабілізація перед знімком: два кадри + пауза, щоб фокус-кільце й повторне компонування осіли. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((r) => { const raf = (window as any).__rf_raf ?? requestAnimationFrame; raf(() => raf(() => r())); }));
  await page.waitForTimeout(150);
}

export interface AssetRecord { readonly kind: 'image' | 'font'; readonly hash: string; readonly bytes: number }

/** Каталог знімання: стани можуть містити fill/select (v1-каталог підходить без змін). */
export interface CaptureCatalog { readonly slices: readonly { readonly id: string; readonly route: string; readonly volatile?: readonly string[]; readonly states: readonly CatalogStateV2[] }[] }

export interface CaptureOptions { readonly freezeTimers?: boolean; readonly baseUrl: string; readonly catalog: Catalog; readonly viewports: readonly number[]; readonly outDir: string; readonly readOnly: boolean; readonly storageStateFor?: (sliceId: string) => string | undefined; readonly gotoTimeoutMs?: number; readonly tolerateFailures?: boolean; readonly freezeRaf?: boolean; readonly loadingSelector?: string; readonly loadingTimeoutMs?: number; readonly trace?: (msg: string) => void;
  /** Загальний бюджет знімання, мс (за замовчуванням 10 хв, 0 = без бюджету). Після нього Chrome вбивається. */
  readonly totalTimeoutMs?: number;
  /** Підміна запуску браузера (тести). */
  readonly launcher?: () => Promise<TrackedBrowser>;
  /** Поруч зі знімком пише `.diag.json`: статус документа, кінцевий URL, помилки консолі, відповіді ≥400, текстові вузли. */
  readonly diagnostics?: boolean }

/** Що зафіксовано під час завантаження сторінки; розбирає ворота GV. */
export interface PageDiag { readonly status: number | null; readonly finalUrl: string; readonly consoleErrors: readonly string[]; readonly badResponses: readonly { readonly url: string; readonly status: number }[]; readonly texts: readonly string[] }

/** Те саме знімання для каталогу зі станами fill/select; код обходу спільний, відрізняється лише тип дій. */
export const captureV2 = (o: Omit<CaptureOptions, 'catalog'> & { readonly catalog: CaptureCatalog }): Promise<string[]> => capture(o as unknown as CaptureOptions);

/** Знімає кожен «зріз:стан:розмір»: PNG повної висоти + траса зліпків після кожного кроку. Нова сторінка на стан (без витоку стану). */
export const CAPTURE_BUDGET_MS = 600_000;

export async function capture(o: CaptureOptions): Promise<string[]> {
  const tracked = await (o.launcher ?? launchTracked)();
  const keys: string[] = [];
  const blocked: { key: string; method: string; url: string }[] = [];
  const budget = o.totalTimeoutMs ?? CAPTURE_BUDGET_MS;
  const inner = captureLoop(o, tracked.browser, keys, blocked);
  let timer: NodeJS.Timeout | undefined; let timedOut = false;
  try {
    if (budget > 0) {
      const deadline = new Promise<void>((res) => { timer = setTimeout(() => { timedOut = true; res(); }, budget); });
      await Promise.race([inner, deadline]);
    } else await inner;
  } finally {
    clearTimeout(timer);
    if (timedOut) { inner.catch(() => undefined); await tracked.kill(); } else await closeQuietly(tracked.browser);
  }
  if (timedOut) {
    if (o.readOnly && o.tolerateFailures !== true) throw new Error(`TIMEOUT capture ${budget} мс: знято ${keys.length} ключів`);
    for (const s of o.catalog.slices) for (const st of s.states) for (const vp of o.viewports) {
      if (st.maxWidth !== undefined && vp > st.maxWidth) continue;
      if (keys.includes(`${s.id}:${st.id}:${vp}`)) continue;
      const base = join(o.outDir, `${s.id}__${st.id}__${vp}`);
      await mkdir(dirname(base), { recursive: true });
      await writeFile(base + '.error.json', JSON.stringify({ message: `TIMEOUT capture ${budget} мс` }));
    }
  }
  if (o.readOnly) { await mkdir(o.outDir, { recursive: true }); await writeFile(join(o.outDir, '_blocked-requests.json'), JSON.stringify(blocked)); }
  return [...keys];
}

async function captureLoop(o: CaptureOptions, browser: Browser, keys: string[], blocked: { key: string; method: string; url: string }[]): Promise<void> {
  {
    for (const s of o.catalog.slices) for (const st of s.states) for (const vp of o.viewports) {
      if (st.maxWidth !== undefined && vp > st.maxWidth) continue;
      const base = join(o.outDir, `${s.id}__${st.id}__${vp}`);
      await mkdir(dirname(base), { recursive: true });
      const ctx = await browser.newContext({ storageState: o.storageStateFor?.(s.id), viewport: { width: vp, height: RENDER_PROFILE.height }, deviceScaleFactor: 1, locale: RENDER_PROFILE.locale, timezoneId: RENDER_PROFILE.timezoneId, colorScheme: RENDER_PROFILE.colorScheme, reducedMotion: RENDER_PROFILE.reducedMotion });
      const page = await ctx.newPage();
      if (o.readOnly) await page.route('**/*', (r) => { const m = r.request().method(); if (m === 'GET' || m === 'HEAD') return r.continue(); blocked.push({ key: `${s.id}:${st.id}:${vp}`, method: m, url: r.request().url() }); return r.abort(); });
      const assets: AssetRecord[] = []; const pending: Promise<void>[] = [];
      const consoleErrors: string[] = []; const badResponses: { url: string; status: number }[] = [];
      let docStatus: number | null = null;
      if (o.diagnostics === true) {
        page.on('console', (m) => { if (m.type() === 'error' && consoleErrors.length < 30) consoleErrors.push(`${m.text().slice(0, 300)} (${m.location().url})`); });
        page.on('pageerror', (e) => { if (consoleErrors.length < 30) consoleErrors.push(`pageerror: ${String(e.message).slice(0, 300)}`); });
        page.on('response', (r) => { if (r.status() >= 400 && badResponses.length < 50) badResponses.push({ url: r.url(), status: r.status() }); });
      }
      page.on('response', (r) => {
        const ct = r.headers()['content-type'] ?? '';
        const kind = ct.startsWith('image/') ? 'image' : /font|woff/.test(ct) ? 'font' : null;
        if (kind) pending.push(r.body().then((b) => { assets.push({ kind, hash: createHash('sha256').update(b).digest('hex'), bytes: b.length }); }, () => undefined));
      });
      if (o.freezeTimers !== false) await page.addInitScript(FREEZE_INTERVALS_JS);
      if (o.freezeRaf === true) await page.addInitScript(FREEZE_RAF_JS);
      try {
        o.trace?.(`${s.id}:${vp} goto`);
        docStatus = (await page.goto(o.baseUrl + s.route, { waitUntil: 'networkidle', timeout: o.gotoTimeoutMs ?? 30000 }))?.status() ?? null;
        o.trace?.(`${s.id}:${vp} primeLazy`);
        await within(primeLazy(page), 30_000, 'primeLazy');
        o.trace?.(`${s.id}:${vp} loadingSelector`);
        if (o.loadingSelector) await page.waitForSelector(o.loadingSelector, { state: 'detached', timeout: o.loadingTimeoutMs ?? 30000 }).catch(() => { throw new Error(`сторінка не догрузилась: лишився плейсхолдер ${o.loadingSelector}`); });
        await page.addStyleTag({ content: FREEZE_CSS });
        o.trace?.(`${s.id}:${vp} fonts`);
        await within(fontsStable(page), 20_000, 'fonts');
        o.trace?.(`${s.id}:${vp} skeleton`);
        var steps: TraceStep[] = [{ step: 'load', skeleton: await within(skeleton(page), 30_000, 'skeleton') }];
        for (const a of st.actions) { const label = await within(act(page, a, o.readOnly), 30_000, 'act'); await within(settle(page), 15_000, 'settle'); steps.push({ step: label, skeleton: await within(skeleton(page), 30_000, 'skeleton') }); }
      } catch (e) {
        // Еталон мусить знятись повністю (виняток). Кандидат, у якого дія недоступна, = спостережуваний дефект: маркер помилки.
        if (o.readOnly && o.tolerateFailures !== true) throw e;
        await writeFile(base + '.error.json', JSON.stringify({ message: String((e as Error).message).split('\n')[0] }));
        await closeQuietly(ctx);
        continue;
      }
      o.trace?.(`${s.id}:${vp} settle`);
      await within(settle(page), 15_000, 'settle');
      o.trace?.(`${s.id}:${vp} pending`);
      await within(Promise.allSettled(pending), 30_000, 'pending');
      assets.sort((a, b) => (a.kind + a.hash).localeCompare(b.kind + b.hash));
      await writeFile(base + '.assets.json', JSON.stringify(assets));
      o.trace?.(`${s.id}:${vp} screenshot`);
      await within(page.screenshot({ path: base + '.png', fullPage: true, animations: 'disabled', caret: 'hide' }), 60_000, 'screenshot');
      await writeFile(base + '.json', JSON.stringify(steps));
      if (o.diagnostics === true) {
        const diag: PageDiag = { status: docStatus, finalUrl: page.url(), consoleErrors, badResponses, texts: steps[0]!.skeleton.els.map((e) => e.text).filter((t) => t !== '') };
        await writeFile(base + '.diag.json', JSON.stringify(diag));
      }
      keys.push(`${s.id}:${st.id}:${vp}`);
      await closeQuietly(ctx);
    }
  }
}

/** Виявлення інтерактивних елементів для метрики повноти каталогу. Повертає селектори. */
export async function discoverInteractive(baseUrl: string, route: string, viewport: number): Promise<string[]> {
  const browser = await launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: viewport, height: RENDER_PROFILE.height } })).newPage();
    await page.goto(baseUrl + route, { waitUntil: 'networkidle' });
    return await page.evaluate(() => Array.from(document.querySelectorAll('a,button,input,select,textarea,[role=button]')).filter((e) => (e as HTMLElement).offsetParent !== null || getComputedStyle(e).position === 'fixed').map((e) => e.className ? `${e.tagName.toLowerCase()}.${String(e.className).trim().split(/\s+/)[0]}` : e.tagName.toLowerCase()));
  } finally { await closeQuietly(browser); }
}
