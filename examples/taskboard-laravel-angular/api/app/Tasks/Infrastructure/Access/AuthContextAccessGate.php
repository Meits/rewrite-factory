<?php

declare(strict_types=1);

namespace App\Tasks\Infrastructure\Access;

use App\Auth\Application\ResolveSessionUser;
use App\Auth\Application\SessionTokens;
use App\Tasks\Application\AccessGate;

/** Єдине місце, де задачі знають про контекст авторизації. */
final readonly class AuthContextAccessGate implements AccessGate
{
    public function __construct(private ResolveSessionUser $resolveUser) {}

    public function sessionCookieName(): string
    {
        return SessionTokens::COOKIE_NAME;
    }

    public function permits(?string $sessionToken): bool
    {
        return ($this->resolveUser)($sessionToken) !== null;
    }
}
