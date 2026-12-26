<?php

declare(strict_types=1);

namespace Tests\Feature\Auth;

final class AuthApiTest extends AuthTestCase
{
    /** @parity auth.test:httponly-cookie-api-me-42fb78 (tests/auth.test.mjs) */
    public function test_login_sets_http_only_cookie_and_me_returns_user(): void
    {
        $res = $this->login();
        $res->assertOk();
        $this->assertMatchesRegularExpression('/tb_session=.+HttpOnly/i', (string) $res->headers->get('set-cookie'));
        $cookie = $this->sessionCookieOf($res);
        $this->assertNotNull($cookie);

        $me = $this->actingWithToken($cookie)->getJson('/api/me');
        $me->assertOk();
        $me->assertJsonPath('user.email', 'admin@example.test');
    }

    /** @parity auth.test:401-3adef6 (tests/auth.test.mjs) */
    public function test_wrong_password_is_401_without_cookie(): void
    {
        $res = $this->login('wrong');
        $res->assertStatus(401);
        $this->assertNull($this->sessionCookieOf($res));
    }

    /** @parity auth.test:cookie-api-401-56ca94 (tests/auth.test.mjs) */
    public function test_api_without_session_or_with_forged_cookie_is_401(): void
    {
        $this->getJson('/api/tasks')->assertStatus(401);
        $this->actingWithToken('1.9999999999.abc')->getJson('/api/tasks')->assertStatus(401);
    }

    /** @parity auth.test:app-login-37afd9 (tests/auth.test.mjs) */
    public function test_me_without_session_is_401_and_logout_clears_cookie(): void
    {
        $this->getJson('/api/me')->assertStatus(401)->assertExactJson(['error' => 'Потрібен вхід']);
        $res = $this->postJson('/api/auth/logout');
        $res->assertOk()->assertExactJson(['ok' => true]);
        $this->assertContains($this->sessionCookieOf($res), ['', 'deleted']);
    }

    public function test_login_validates_required_fields_with_string_messages(): void
    {
        $this->postJson('/api/auth/login', [])->assertStatus(422)->assertExactJson(
            ['errors' => ['email' => 'Вкажіть пошту', 'password' => 'Вкажіть пароль']],
        );
        $this->postJson('/api/auth/login', ['email' => 5, 'password' => 'x'])->assertStatus(422)->assertExactJson(
            ['errors' => ['email' => 'Вкажіть пошту']],
        );
    }

    public function test_login_does_not_trim_credentials(): void
    {
        $this->postJson('/api/auth/login', ['email' => 'admin@example.test', 'password' => ' secret '])->assertStatus(401);
        $this->postJson('/api/auth/login', ['email' => ' ', 'password' => 'secret'])->assertStatus(401);
    }

    public function test_login_returns_user_payload_in_original_shape(): void
    {
        $this->login()->assertExactJson(['user' => ['id' => 1, 'email' => 'admin@example.test', 'name' => 'Admin']]);
    }
}
