<?php

declare(strict_types=1);

namespace App\Auth\Application;

final readonly class StoredUser
{
    public function __construct(
        public AuthenticatedUser $user,
        public string $passwordHash,
    ) {}
}
