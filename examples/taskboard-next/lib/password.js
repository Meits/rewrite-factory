import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';

const ITERATIONS = 100000;
const KEY_LENGTH = 32;
const derive = (password, salt, iterations) => pbkdf2Sync(password, salt, iterations, KEY_LENGTH, 'sha256');

/** Формат: pbkdf2-sha256$<iterations>$<salt>$<hash hex>; сіль береться як рядок, не як байти. */
export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `pbkdf2-sha256$${ITERATIONS}$${salt}$${derive(password, salt, ITERATIONS).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [, iterations, salt, hash] = stored.split('$');
  return timingSafeEqual(derive(password, salt, Number(iterations)), Buffer.from(hash, 'hex'));
}
