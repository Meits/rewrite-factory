// PreToolUse-хук виконавця: stdin = JSON події Claude Code; конфіг шляхом у RF_GUARD_CONFIG.
// Відмова = код 2 і причина в stderr (її бачить модель). Це перехоплення на рівні інструмента, не ОС-ізоляція (4.2/5.2 «частково»).
import { readFileSync, appendFileSync } from 'node:fs';
import { decideTool, type GuardConfig } from '../core/write-guard.ts';
import { maskSecrets } from '../core/secrets.ts';

const cfgPath = process.env.RF_GUARD_CONFIG;
if (!cfgPath) { process.stderr.write('RF_GUARD_CONFIG не задано: хук відмовляє за замовчуванням\n'); process.exit(2); }
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as GuardConfig & { auditLog?: string };
let ev: { tool_name?: string; tool_input?: Record<string, unknown> };
try { ev = JSON.parse(readFileSync(0, 'utf8')); } catch { process.stderr.write('нерозбірна подія хука\n'); process.exit(2); }
const d = decideTool(ev.tool_name ?? '', ev.tool_input ?? {}, cfg);
if (cfg.auditLog) appendFileSync(cfg.auditLog, maskSecrets(JSON.stringify({ tool: ev.tool_name, allow: d.allow, reason: d.allow ? undefined : d.reason })) + '\n');
if (!d.allow) { process.stderr.write(d.reason + '\n'); process.exit(2); }
