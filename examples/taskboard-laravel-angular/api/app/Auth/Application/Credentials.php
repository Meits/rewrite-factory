<?php

declare(strict_types=1);

namespace App\Auth\Application;

final readonly class Credentials
{
    public function __construct(
        public string $email,
        public string $password,
    ) {}
}
