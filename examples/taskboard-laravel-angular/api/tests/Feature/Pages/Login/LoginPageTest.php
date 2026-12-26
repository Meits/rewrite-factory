<?php

declare(strict_types=1);

namespace Tests\Feature\Pages\Login;

use App\Auth\Infrastructure\Persistence\User;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Tests\TestCase;

/**
 * Контракт, на який спирається сторінка `/login`: успіх = 2xx і cookie сесії,
 * помилка = `error` або перше значення `errors`, яке сторінка показує в role="alert".
 *
 * @parity app/login/page.js, app/api/auth/login/route.js
 */
final class LoginPageTest extends TestCase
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

    public function test_valid_credentials_succeed_and_set_the_session_cookie(): void
    {
        $res = $this->postJson('/api/auth/login', ['email' => 'admin@example.test', 'password' => 'secret']);

        $res->assertOk();
        $names = array_map(
            static fn ($cookie): string => $cookie->getName(),
            $res->headers->getCookies(),
        );
        $this->assertContains(self::COOKIE, $names);
    }

    public function test_wrong_password_gives_the_message_shown_in_the_alert(): void
    {
        $this->postJson('/api/auth/login', ['email' => 'admin@example.test', 'password' => 'wrong'])
            ->assertStatus(401)
            ->assertExactJson(['error' => 'Невірна пошта або пароль']);
    }

    public function test_empty_form_gives_the_email_error_first(): void
    {
        $res = $this->postJson('/api/auth/login', ['email' => '', 'password' => '']);

        $res->assertStatus(422);
        /** @var array<string, string> $errors */
        $errors = $res->json('errors');
        $this->assertSame('Вкажіть пошту', array_values($errors)[0]);
    }

    public function test_missing_password_only_reports_the_password(): void
    {
        $this->postJson('/api/auth/login', ['email' => 'admin@example.test', 'password' => ''])
            ->assertStatus(422)
            ->assertExactJson(['errors' => ['password' => 'Вкажіть пароль']]);
    }
}
