import assert from 'node:assert/strict';
import { listItems } from '../src/api.js';
// @parity T-items-shape
const r = listItems();
assert.equal(r.items.length, 3);
assert.equal(r.items[0].client, 'Іваненко');
// @parity T-items-total
assert.equal(r.items[1].total, 830);
assert.equal(r.items[2].status, 'cancelled');
