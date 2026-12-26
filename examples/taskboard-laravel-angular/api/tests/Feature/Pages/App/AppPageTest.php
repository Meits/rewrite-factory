<?php

declare(strict_types=1);

namespace Tests\Feature\Pages\App;

use App\Auth\Infrastructure\Persistence\User;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Tests\TestCase;

/**
 * Джерело очікувань: app/app/page.js, lib/tasks.js (listTasks: ORDER BY id), lib/auth.js (requireUser) оригіналу.
 */
final class AppPageTest extends TestCase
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

    public function test_lists_rows_ordered_by_id_with_table_fields(): void
    {
        DB::table('tasks')->insert(['title' => 'Друга', 'status' => 'done', 'priority' => 'high', 'due_date' => '2026-01-15']);
        DB::table('tasks')->insert(['title' => 'Перша', 'description' => 'не показується']);

        $res = $this->loggedIn()->getJson('/api/pages/app');

        $res->assertOk();
        $res->assertExactJson(['tasks' => [
            ['id' => 1, 'title' => 'Друга', 'priority' => 'high', 'due_date' => '2026-01-15', 'status' => 'done'],
            ['id' => 2, 'title' => 'Перша', 'priority' => 'normal', 'due_date' => null, 'status' => 'open'],
        ]]);
    }

    public function test_empty_board_returns_empty_list(): void
    {
        $this->loggedIn()->getJson('/api/pages/app')->assertOk()->assertExactJson(['tasks' => []]);
    }

    public function test_cyrillic_is_not_escaped_in_the_body(): void
    {
        DB::table('tasks')->insert(['title' => 'Кирилиця']);

        $body = $this->loggedIn()->get('/api/pages/app', ['Accept' => 'application/json'])->getContent();

        $this->assertIsString($body);
        $this->assertStringContainsString('"title":"Кирилиця"', $body);
    }

    public function test_without_session_responds_401(): void
    {
        $this->getJson('/api/pages/app')->assertStatus(401)->assertExactJson(['error' => 'Потрібен вхід']);
    }

    public function test_forged_session_responds_401(): void
    {
        $this->withCredentials()->withUnencryptedCookie(self::COOKIE, '1.9999999999.deadbeef')
            ->getJson('/api/pages/app')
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
