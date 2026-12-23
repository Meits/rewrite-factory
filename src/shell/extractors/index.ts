import { jsTestExtractor } from './js-tests.ts';
import type { TestExtractor } from './types.ts';

/** Реєстр витягувачів тестів оригіналу. Інша мова = новий файл у цій теці й рядок тут; ядро не змінюється. */
export const TEST_EXTRACTORS: readonly TestExtractor[] = [jsTestExtractor];
export type { ExtractedTest, TestExtractor } from './types.ts';
