<?php

declare(strict_types=1);

namespace App\Auth\Application;

interface SessionTokens
{
    public const COOKIE_NAME = 'tb_session';

    public const TTL_SECONDS = 60 * 60 * 24 * 7;

    public function issue(int $userId): string;

    /** Ідентифікатор користувача з чинного підписаного токена; для підробленого чи простроченого — null. */
    public function userIdFrom(?string $token): ?int;
}
