<?php

declare(strict_types=1);

namespace App\Auth\Infrastructure\Security;

use App\Auth\Application\PasswordVerifier;

/** Формат: pbkdf2-sha256$<iterations>$<salt>$<hash hex>; сіль береться як рядок, не як байти. */
final class Pbkdf2PasswordHasher implements PasswordVerifier
{
    private const ALGORITHM = 'pbkdf2-sha256';

    private const ITERATIONS = 100000;

    private const KEY_LENGTH_HEX = 64;

    public function hash(string $password, ?string $salt = null): string
    {
        $salt ??= bin2hex(random_bytes(16));

        return implode('$', [
            self::ALGORITHM,
            self::ITERATIONS,
            $salt,
            $this->derive($password, $salt, self::ITERATIONS),
        ]);
    }

    public function verify(string $password, string $stored): bool
    {
        $parts = explode('$', $stored);
        if (count($parts) !== 4 || $parts[0] !== self::ALGORITHM || ! ctype_digit($parts[1])) {
            return false;
        }
        $iterations = (int) $parts[1];
        if ($iterations < 1) {
            return false;
        }

        return hash_equals($this->derive($password, $parts[2], $iterations), strtolower($parts[3]));
    }

    /** @param int<1, max> $iterations */
    private function derive(string $password, string $salt, int $iterations): string
    {
        return hash_pbkdf2('sha256', $password, $salt, $iterations, self::KEY_LENGTH_HEX);
    }
}
