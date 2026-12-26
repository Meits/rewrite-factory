<?php

declare(strict_types=1);

namespace App\Auth\Application;

final readonly class SessionGrant
{
    public function __construct(
        public AuthenticatedUser $user,
        public string $token,
    ) {}
}
