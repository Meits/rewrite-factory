<?php

declare(strict_types=1);

namespace App\Tasks\Application;

/** Межа з контекстом авторизації: чи відповідає токен сесії чинному користувачеві. */
interface AccessGate
{
    public function sessionCookieName(): string;

    public function permits(?string $sessionToken): bool;
}
