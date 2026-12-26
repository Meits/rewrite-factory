<?php

declare(strict_types=1);

namespace Tests\Feature\Tasks;

use App\Tasks\Application\AccessGate;
use App\Tasks\Infrastructure\TasksServiceProvider;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Tests\TestCase;

abstract class TasksTestCase extends TestCase
{
    protected const COOKIE = 'tb_session';

    protected const VALID_TOKEN = 'valid-session';

    /**
     * Міграції написані під Postgres (`now()`, `serial`) і на sqlite з phpunit.xml не виконуються,
     * тому тестова таблиця будується тими самими колонками.
     */
    protected function setUp(): void
    {
        parent::setUp();
        Schema::create('tasks', function (Blueprint $table): void {
            $table->increments('id');
            $table->text('title');
            $table->text('description')->default('');
            $table->text('status')->default('open');
            $table->text('priority')->default('normal');
            $table->date('due_date')->nullable();
            $table->timestamp('created_at')->useCurrent();
        });
        // Провайдер реєструється першим, інакше маршрути перезапишуть підміну шлюзу.
        $this->app?->register(TasksServiceProvider::class);
        $this->app?->instance(AccessGate::class, new FakeAccessGate(self::VALID_TOKEN, self::COOKIE));
    }

    protected function loggedIn(): static
    {
        return $this->withCredentials()->withUnencryptedCookie(self::COOKIE, self::VALID_TOKEN);
    }
}
