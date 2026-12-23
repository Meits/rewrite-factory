import { rollup } from './rollup.js';
import { loadEmployee } from './roster.js';
export const loadHome = () => [rollup(), loadEmployee()];
