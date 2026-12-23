import type { GeneratorSet } from '../../core/generator.ts';
import { NEXTJS_LARAVEL_ANGULAR } from './nextjs__laravel-angular/index.ts';

/** Реєстр наборів: manifest.generators називає ключ. */
export const GENERATOR_SETS: Readonly<Record<string, GeneratorSet>> = { [NEXTJS_LARAVEL_ANGULAR.name]: NEXTJS_LARAVEL_ANGULAR };
