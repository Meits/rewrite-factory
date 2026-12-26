<?php

declare(strict_types=1);

namespace App\Auth\Application;

interface PasswordVerifier
{
    public function verify(string $password, string $stored): bool;
}
