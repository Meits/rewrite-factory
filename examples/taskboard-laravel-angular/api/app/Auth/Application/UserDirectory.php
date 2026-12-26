<?php

declare(strict_types=1);

namespace App\Auth\Application;

interface UserDirectory
{
    public function findByEmail(string $email): ?StoredUser;

    public function findById(int $id): ?AuthenticatedUser;
}
