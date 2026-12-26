<?php

declare(strict_types=1);

namespace App\Auth\Infrastructure\Console;

use App\Auth\Infrastructure\Persistence\User;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Console\Command;

final class SeedAdminUserCommand extends Command
{
    protected $signature = 'auth:seed-admin';

    protected $description = 'Створює демо-користувача admin@example.test, якщо його ще немає';

    public function handle(Pbkdf2PasswordHasher $hasher): int
    {
        $user = User::query()->firstOrCreate(
            ['email' => 'admin@example.test'],
            ['name' => 'Admin', 'password_hash' => $hasher->hash('secret')],
        );
        $this->info($user->wasRecentlyCreated ? 'seed: 1 user' : 'seed: user already exists');

        return self::SUCCESS;
    }
}
