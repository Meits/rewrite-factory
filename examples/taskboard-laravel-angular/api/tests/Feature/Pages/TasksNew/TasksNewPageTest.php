<?php

declare(strict_types=1);

namespace Tests\Feature\Pages\TasksNew;

use App\Auth\Infrastructure\Persistence\User;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Tests\TestCase;

/**
 * @parity Джерело очікувань: app/app/tasks/new/page.js, lib/auth.js (requireUser) оригіналу.
 */
final class TasksNewPageTest extends TestCase
{
    private const COOKIE = 'tb_session';

    protected function setUp(): void
    {
        parent::setUp();
        Schema::create('users', function (Blueprint $table): void {
            $table->increments('id');
            $table->text('email')->unique();
            $table->text('name');
            $table->text('password_hash');
        });
        User::query()->create([
            'email' => 'admin@example.test',
            'name' => 'Admin',
            'password_hash' => (new Pbkdf2PasswordHasher)->hash('secret'),
        ]);
    }

    public function test_signed_in_user_gets_empty_success(): void
    {
        $this->loggedIn()->getJson('/api/pages/tasks-new')->assertNoContent();
    }

    public function test_without_session_responds_401(): void
    {
        $this->getJson('/api/pages/tasks-new')->assertStatus(401)->assertExactJson(['error' => 'Потрібен вхід']);
    }

    public function test_forged_session_responds_401(): void
    {
        $this->withCredentials()->withUnencryptedCookie(self::COOKIE, '1.9999999999.deadbeef')
            ->getJson('/api/pages/tasks-new')
            ->assertStatus(401);
    }

    private function loggedIn(): static
    {
        $login = $this->postJson('/api/auth/login', ['email' => 'admin@example.test', 'password' => 'secret']);
        $token = '';
        foreach ($login->headers->getCookies() as $cookie) {
            if ($cookie->getName() === self::COOKIE) {
                $token = $cookie->getValue() ?? '';
            }
        }

        return $this->withCredentials()->withUnencryptedCookie(self::COOKIE, $token);
    }
}
