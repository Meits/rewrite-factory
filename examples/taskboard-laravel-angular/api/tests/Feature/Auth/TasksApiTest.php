<?php

declare(strict_types=1);

namespace Tests\Feature\Auth;

use Illuminate\Support\Facades\DB;

final class TasksApiTest extends AuthTestCase
{
    /** @parity tasks.test:ba4361 (tests/tasks.test.mjs) */
    public function test_list_contains_seeded_data(): void
    {
        foreach (range(1, 9) as $day) {
            DB::table('tasks')->insert(['title' => 'Задача '.$day, 'due_date' => sprintf('2026-01-%02d', $day + 8)]);
        }

        $res = $this->loggedIn()->getJson('/api/tasks');
        $res->assertOk();
        $this->assertGreaterThanOrEqual(9, count($res->json('tasks')));
        $this->assertSame('2026-01-09', $res->json('tasks.0.due_date'));
    }

    /** @parity tasks.test:422-errors-1ef63d (tests/tasks.test.mjs) */
    public function test_create_without_title_or_with_bad_date_is_422(): void
    {
        $res = $this->loggedIn()->postJson('/api/tasks', ['title' => '   ', 'due_date' => '2026-02-30']);
        $res->assertStatus(422);
        $this->assertNotEmpty($res->json('errors.title'));
        $this->assertNotEmpty($res->json('errors.due_date'));
    }

    /** @parity tasks.test:patch-5069d6 (tests/tasks.test.mjs) */
    public function test_create_read_and_patch_status(): void
    {
        $this->loggedIn();
        $created = $this->postJson('/api/tasks', ['title' => 'Тестова задача', 'priority' => 'high']);
        $created->assertStatus(201);
        $id = $created->json('task.id');
        $this->assertSame('open', $created->json('task.status'));

        $patched = $this->patchJson('/api/tasks/'.$id, ['status' => 'done']);
        $patched->assertOk();
        $this->assertSame('done', $patched->json('task.status'));
        $this->assertSame('high', $patched->json('task.priority'));

        $read = $this->getJson('/api/tasks/'.$id);
        $this->assertSame('Тестова задача', $read->json('task.title'));
    }

    /** @parity tasks.test:patch-422-id-404-6a94c8 (tests/tasks.test.mjs) */
    public function test_patch_unknown_status_is_422_and_missing_id_is_404(): void
    {
        DB::table('tasks')->insert(['title' => 'Перша']);
        $this->loggedIn();

        $this->patchJson('/api/tasks/1', ['status' => 'x'])->assertStatus(422);
        $this->getJson('/api/tasks/999999')->assertStatus(404);
        $this->getJson('/api/tasks/abc')->assertStatus(404);
    }
}
