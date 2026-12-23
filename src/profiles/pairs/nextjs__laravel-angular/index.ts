import type { GeneratorSet } from '../../../core/generator.ts';
import { apiRoutes } from './api-routes.ts';
import { i18n } from './i18n.ts';
import { migrations } from './migrations.ts';
import { models } from './models.ts';
import { nav } from './nav.ts';
import { permissions } from './permissions.ts';
import { routes } from './routes.ts';
import { scaffold } from './scaffold.ts';
import { styles } from './styles.ts';

export const NEXTJS_LARAVEL_ANGULAR: GeneratorSet = {
  name: 'nextjs__laravel-angular',
  generators: [migrations, styles, i18n, routes, apiRoutes, nav, permissions, models, scaffold],
};
