<?php

declare(strict_types=1);

namespace Tests\Feature\Tasks;

use App\Tasks\Application\AccessGate;

final readonly class FakeAccessGate implements AccessGate
{
    public function __construct(private string $validToken, private string $cookieName) {}

    public function sessionCookieName(): string
    {
        return $this->cookieName;
    }

    public function permits(?string $sessionToken): bool
    {
        return $sessionToken === $this->validToken;
    }
}
