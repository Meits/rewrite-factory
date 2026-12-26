<?php

declare(strict_types=1);

namespace Tests\Feature\Tasks;

use Illuminate\Support\Facades\DB;

/**
 * Джерело очікувань: tests/tasks.test.mjs, app/api/tasks/route.js, app/api/tasks/[id]/route.js, lib/validation.js оригіналу.
 */
final class TasksApiTest extends TasksTestCase
{
    public function test_list_is_ordered_by_id_and_keeps_date_as_plain_string(): void
    {
        foreach (range(1, 9) as $day) {
            DB::table('tasks')->insert(['title' => 'Задача '.$day, 'due_date' => sprintf('2026-01-%02d', $day + 8)]);
        }

        $res = $this->loggedIn()->getJson('/api/tasks');

        $res->assertOk();
        $this->assertCount(9, $res->json('tasks'));
        $this->assertSame([1, 2, 3, 4, 5, 6, 7, 8, 9], array_column($res->json('tasks'), 'id'));
        $this->assertSame('2026-01-09', $res->json('tasks.0.due_date'));
        $this->assertSame(
            ['id', 'title', 'description', 'status', 'priority', 'due_date', 'created_at'],
            array_keys($res->json('tasks.0')),
        );
    }

    public function test_empty_list_is_an_empty_array(): void
    {
        $this->loggedIn()->getJson('/api/tasks')->assertOk()->assertExactJson(['tasks' => []]);
    }

    public function test_created_at_is_utc_iso_with_milliseconds(): void
    {
        DB::table('tasks')->insert(['title' => 'Перша', 'created_at' => '2026-01-15 10:20:30']);

        $this->assertSame('2026-01-15T10:20:30.000Z', $this->loggedIn()->getJson('/api/tasks/1')->json('task.created_at'));
    }

    public function test_cyrillic_is_not_escaped_in_the_body(): void
    {
        DB::table('tasks')->insert(['title' => 'Кирилиця']);

        $body = $this->loggedIn()->get('/api/tasks/1', ['Accept' => 'application/json'])->getContent();

        $this->assertIsString($body);
        $this->assertStringContainsString('"title":"Кирилиця"', $body);
    }

    public function test_create_applies_defaults_and_returns_201(): void
    {
        $res = $this->loggedIn()->postJson('/api/tasks', ['title' => '  Нова  ']);

        $res->assertStatus(201);
        $this->assertSame('Нова', $res->json('task.title'));
        $this->assertSame('', $res->json('task.description'));
        $this->assertSame('open', $res->json('task.status'));
        $this->assertSame('normal', $res->json('task.priority'));
        $this->assertNull($res->json('task.due_date'));
        $this->assertSame(1, DB::table('tasks')->count());
    }

    public function test_create_stores_all_given_fields(): void
    {
        $res = $this->loggedIn()->postJson('/api/tasks', [
            'title' => 'Тестова задача',
            'description' => ' опис ',
            'status' => 'done',
            'priority' => 'high',
            'due_date' => '2026-02-28',
        ]);

        $res->assertStatus(201);
        $this->assertSame('опис', $res->json('task.description'));
        $this->assertSame('done', $res->json('task.status'));
        $this->assertSame('high', $res->json('task.priority'));
        $this->assertSame('2026-02-28', $res->json('task.due_date'));
        $this->assertSame('2026-02-28', DB::table('tasks')->value('due_date'));
    }

    public function test_create_without_title_or_with_bad_date_is_422_with_one_message_per_field(): void
    {
        $res = $this->loggedIn()->postJson('/api/tasks', ['title' => '   ', 'due_date' => '2026-02-30']);

        $res->assertStatus(422);
        $res->assertExactJson(['errors' => ['title' => 'Вкажіть назву задачі', 'due_date' => 'Некоректна дата']]);
        $this->assertSame(0, DB::table('tasks')->count());
    }

    public function test_create_reports_every_invalid_field(): void
    {
        $res = $this->loggedIn()->postJson('/api/tasks', [
            'title' => str_repeat('я', 201),
            'description' => 5,
            'status' => 'x',
            'priority' => 'urgent',
            'due_date' => 'вчора',
        ]);

        $res->assertStatus(422);
        $res->assertExactJson(['errors' => [
            'title' => 'Назва не довша за 200 символів',
            'description' => 'Опис має бути текстом',
            'status' => 'Невідомий статус',
            'priority' => 'Невідомий пріоритет',
            'due_date' => 'Некоректна дата',
        ]]);
    }

    public function test_create_with_unparsable_or_non_object_body_is_treated_as_empty(): void
    {
        $this->loggedIn();

        foreach (['{oops', '[1,2]', '"text"', ''] as $raw) {
            $res = $this->call('POST', '/api/tasks', [], [self::COOKIE => self::VALID_TOKEN], [], [
                'CONTENT_TYPE' => 'application/json',
                'HTTP_ACCEPT' => 'application/json',
            ], $raw);
            $res->assertStatus(422);
            $this->assertSame('Вкажіть назву задачі', $res->json('errors.title'));
        }
    }

    public function test_status_is_not_trimmed_before_validation(): void
    {
        $this->loggedIn()->postJson('/api/tasks', ['title' => 'Т', 'status' => ' open'])
            ->assertStatus(422)
            ->assertJsonPath('errors.status', 'Невідомий статус');
    }

    public function test_show_returns_task(): void
    {
        DB::table('tasks')->insert(['title' => 'Перша', 'priority' => 'low']);

        $res = $this->loggedIn()->getJson('/api/tasks/1');

        $res->assertOk();
        $this->assertSame('Перша', $res->json('task.title'));
        $this->assertSame('low', $res->json('task.priority'));
    }

    public function test_patch_changes_only_given_fields(): void
    {
        $id = $this->loggedIn()->postJson('/api/tasks', ['title' => 'Тестова задача', 'priority' => 'high'])->json('task.id');

        $patched = $this->patchJson('/api/tasks/'.$id, ['status' => 'done']);

        $patched->assertOk();
        $this->assertSame('done', $patched->json('task.status'));
        $this->assertSame('high', $patched->json('task.priority'));
        $this->assertSame('Тестова задача', $this->getJson('/api/tasks/'.$id)->json('task.title'));
    }

    public function test_patch_can_clear_due_date_and_description(): void
    {
        DB::table('tasks')->insert(['title' => 'Т', 'description' => 'старий', 'due_date' => '2026-03-01']);

        $res = $this->loggedIn()->patchJson('/api/tasks/1', ['due_date' => null, 'description' => null]);

        $res->assertOk();
        $this->assertNull($res->json('task.due_date'));
        $this->assertSame('', $res->json('task.description'));
    }

    public function test_patch_with_empty_body_returns_task_unchanged(): void
    {
        DB::table('tasks')->insert(['title' => 'Т']);

        $res = $this->loggedIn()->patchJson('/api/tasks/1', []);

        $res->assertOk();
        $this->assertSame('Т', $res->json('task.title'));
    }

    public function test_patch_validates_only_given_fields(): void
    {
        DB::table('tasks')->insert(['title' => 'Т']);

        $this->loggedIn()->patchJson('/api/tasks/1', ['status' => 'x'])
            ->assertStatus(422)
            ->assertExactJson(['errors' => ['status' => 'Невідомий статус']]);
        $this->patchJson('/api/tasks/1', ['title' => ' '])
            ->assertStatus(422)
            ->assertExactJson(['errors' => ['title' => 'Вкажіть назву задачі']]);
    }

    public function test_missing_or_malformed_id_is_404(): void
    {
        DB::table('tasks')->insert(['title' => 'Т']);
        $this->loggedIn();

        foreach (['999999', 'abc', '0', '01', '-1', '1.5', '2147483648', '99999999999999999999'] as $id) {
            $this->getJson('/api/tasks/'.$id)->assertStatus(404)->assertExactJson(['error' => 'Задачу не знайдено']);
        }
    }

    public function test_patch_of_missing_task_is_404_even_with_invalid_body(): void
    {
        $this->loggedIn()->patchJson('/api/tasks/999999', ['status' => 'x'])
            ->assertStatus(404)
            ->assertExactJson(['error' => 'Задачу не знайдено']);
    }

    public function test_anonymous_requests_are_401_before_anything_else(): void
    {
        DB::table('tasks')->insert(['title' => 'Т']);

        $this->getJson('/api/tasks')->assertStatus(401)->assertExactJson(['error' => 'Потрібен вхід']);
        $this->postJson('/api/tasks', ['title' => ''])->assertStatus(401);
        $this->getJson('/api/tasks/1')->assertStatus(401);
        $this->getJson('/api/tasks/999999')->assertStatus(401);
        $this->patchJson('/api/tasks/1', ['status' => 'x'])->assertStatus(401);
    }

    public function test_wrong_session_token_is_401(): void
    {
        $this->withCredentials()->withUnencryptedCookie(self::COOKIE, 'forged')
            ->getJson('/api/tasks')
            ->assertStatus(401);
    }
}
