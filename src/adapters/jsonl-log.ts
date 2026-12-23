import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { maskSecrets } from '../core/secrets.ts';
import type { EventLog, FactoryEvent } from '../ports/event-log.ts';

/** Журнал подій: один JSON-рядок на подію, дописується, не переписується. */
export class JsonlLog implements EventLog {
  readonly #path: string;
  readonly #secrets: readonly string[];

  constructor(path: string, secrets: readonly string[] = []) {
    this.#path = path;
    this.#secrets = secrets;
  }

  async append(event: FactoryEvent): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    const line = maskSecrets(JSON.stringify({ ts: new Date().toISOString(), ...event }), this.#secrets);
    await appendFile(this.#path, line + '\n', 'utf8');
  }
}
