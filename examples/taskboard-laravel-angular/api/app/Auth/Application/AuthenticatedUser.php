<?php

declare(strict_types=1);

namespace App\Auth\Application;

final readonly class AuthenticatedUser
{
    public function __construct(
        public int $id,
        public string $email,
        public string $name,
    ) {}
}
