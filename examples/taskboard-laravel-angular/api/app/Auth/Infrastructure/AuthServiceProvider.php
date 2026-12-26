<?php

declare(strict_types=1);

namespace App\Auth\Infrastructure;

use App\Auth\Application\PasswordVerifier;
use App\Auth\Application\SessionTokens;
use App\Auth\Application\UserDirectory;
use App\Auth\Infrastructure\Console\SeedAdminUserCommand;
use App\Auth\Infrastructure\Persistence\EloquentUserDirectory;
use App\Auth\Infrastructure\Security\HmacSessionTokens;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Contracts\Foundation\Application;
use Illuminate\Support\ServiceProvider;

final class AuthServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->bind(UserDirectory::class, EloquentUserDirectory::class);
        $this->app->bind(PasswordVerifier::class, Pbkdf2PasswordHasher::class);
        $this->app->bind(SessionTokens::class, static function (Application $app): HmacSessionTokens {
            $secret = $app->make('config')->get('app.key');

            return new HmacSessionTokens(is_string($secret) && $secret !== '' ? $secret : 'dev-only-session-secret');
        });
    }

    public function boot(): void
    {
        if ($this->app->runningInConsole()) {
            $this->commands([SeedAdminUserCommand::class]);
        }
    }
}
