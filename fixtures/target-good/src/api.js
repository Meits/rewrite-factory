import { ORDERS } from './data.js';
export const listItems = () => ({ items: ORDERS.map((o) => ({ ...o, requestedAt: Date.now() })) });
