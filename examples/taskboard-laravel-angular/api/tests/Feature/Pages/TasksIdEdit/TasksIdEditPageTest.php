<?php

declare(strict_types=1);

namespace Tests\Feature\Pages\TasksIdEdit;

use App\Auth\Infrastructure\Persistence\User;
use App\Auth\Infrastructure\Security\Pbkdf2PasswordHasher;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use PHPUnit\Framework\Attributes\DataProvider;
use Tests\TestCase;

/**
 * Джерело очікувань: app/app/tasks/[id]/edit/page.js, lib/tasks.js (parseId, findTask), lib/auth.js (requireUser) оригіналу.
 */
final class TasksIdEditPageTest extends TestCase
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

    public function test_returns_the_fields_prefilled_in_the_form(): void
    {
        DB::table('tasks')->insert([
            'title' => 'Купити молоко',
            'description' => "Два рядки\nопису",
            'status' => 'done',
            'priority' => 'high',
            'due_date' => '2026-01-15',
        ]);

        $res = $this->loggedIn()->getJson('/api/pages/tasks-id-edit/1');

        $res->assertOk();
        $res->assertExactJson(['task' => [
            'id' => 1,
            'title' => 'Купити молоко',
            'description' => "Два рядки\nопису",
            'status' => 'done',
            'priority' => 'high',
            'due_date' => '2026-01-15',
        ]]);
    }

    public function test_task_without_date_has_null_due_date_and_empty_description(): void
    {
        DB::table('tasks')->insert(['title' => 'Без дати']);

        $res = $this->loggedIn()->getJson('/api/pages/tasks-id-edit/1');

        $res->assertOk();
        $this->assertNull($res->json('task.due_date'));
        $this->assertSame('', $res->json('task.description'));
        $this->assertSame('open', $res->json('task.status'));
        $this->assertSame('normal', $res->json('task.priority'));
    }

    public function test_cyrillic_is_not_escaped_in_the_body(): void
    {
        DB::table('tasks')->insert(['title' => 'Кирилиця']);

        $body = $this->loggedIn()->get('/api/pages/tasks-id-edit/1', ['Accept' => 'application/json'])->getContent();

        $this->assertIsString($body);
        $this->assertStringContainsString('"title":"Кирилиця"', $body);
    }

    public function test_without_session_responds_401(): void
    {
        DB::table('tasks')->insert(['title' => 'Задача']);

        $this->getJson('/api/pages/tasks-id-edit/1')->assertStatus(401)->assertExactJson(['error' => 'Потрібен вхід']);
    }

    public function test_forged_session_responds_401(): void
    {
        DB::table('tasks')->insert(['title' => 'Задача']);

        $this->withCredentials()->withUnencryptedCookie(self::COOKIE, '1.9999999999.deadbeef')
            ->getJson('/api/pages/tasks-id-edit/1')
            ->assertStatus(401);
    }

    public function test_unknown_task_responds_404(): void
    {
        $this->loggedIn()->getJson('/api/pages/tasks-id-edit/999')->assertStatus(404)->assertExactJson(['error' => 'Задачу не знайдено']);
    }

    /** @return array<string, array{string}> */
    public static function malformedIds(): array
    {
        return [
            'нуль' => ['0'],
            'провідний нуль' => ['01'],
            'мінус' => ['-1'],
            'дріб' => ['1.5'],
            'текст' => ['abc'],
            'понад int4' => ['2147483648'],
            'величезне' => ['99999999999999999999'],
        ];
    }

    #[DataProvider('malformedIds')]
    public function test_malformed_id_responds_404_even_when_a_task_exists(string $id): void
    {
        DB::table('tasks')->insert(['title' => 'Задача']);

        $this->loggedIn()->getJson('/api/pages/tasks-id-edit/'.$id)->assertStatus(404);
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
