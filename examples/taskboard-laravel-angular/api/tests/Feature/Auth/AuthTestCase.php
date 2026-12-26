<?php

declare(strict_types=1);

namespace Tests\Feature\Auth;

use App\Auth\Infrastructure\Persistence\User;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Illuminate\Testing\TestResponse;
use Symfony\Component\HttpFoundation\Response;
use Tests\TestCase;

abstract class AuthTestCase extends TestCase
{
    protected const SESSION_COOKIE = 'tb_session';

    /**
     * Міграції схеми написані під Postgres (`now()`, `serial`) і не виконуються на sqlite у phpunit.xml,
     * тому тестова база будується тут тими самими колонками.
     */
    protected function setUp(): void
    {
        parent::setUp();
        Schema::create('users', function (Blueprint $table): void {
            $table->increments('id');
            $table->text('email')->unique();
            $table->text('name');
            $table->text('password_hash');
        });
        Schema::create('tasks', function (Blueprint $table): void {
            $table->increments('id');
            $table->text('title');
            $table->text('description')->default('');
            $table->text('status')->default('open');
            $table->text('priority')->default('normal');
            $table->date('due_date')->nullable();
            $table->timestamp('created_at')->useCurrent();
        });
        User::query()->create([
            'email' => 'admin@example.test',
            'name' => 'Admin',
            'password_hash' => (new Pbkdf2PasswordHasher)->hash('secret'),
        ]);
    }

    /** @return TestResponse<Response> */
    protected function login(string $password = 'secret'): TestResponse
    {
        return $this->postJson('/api/auth/login', ['email' => 'admin@example.test', 'password' => $password]);
    }

    /** @param TestResponse<Response> $response */
    protected function sessionCookieOf(TestResponse $response): ?string
    {
        foreach ($response->headers->getCookies() as $cookie) {
            if ($cookie->getName() === self::SESSION_COOKIE) {
                return $cookie->getValue();
            }
        }

        return null;
    }

    /** JSON-запити тестового клієнта передають cookie лише з withCredentials(). */
    protected function actingWithToken(string $token): static
    {
        return $this->withCredentials()->withUnencryptedCookie(self::SESSION_COOKIE, $token);
    }

    protected function loggedIn(): static
    {
        return $this->actingWithToken((string) $this->sessionCookieOf($this->login()));
    }
}
