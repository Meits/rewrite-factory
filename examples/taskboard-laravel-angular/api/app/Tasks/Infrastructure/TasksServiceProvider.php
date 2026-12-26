<?php

declare(strict_types=1);

namespace App\Tasks\Infrastructure;

use App\Tasks\Application\AccessGate;
use App\Tasks\Application\TaskRepository;
use App\Tasks\Infrastructure\Access\AuthContextAccessGate;
use App\Tasks\Infrastructure\Persistence\EloquentTaskRepository;
use Illuminate\Support\ServiceProvider;

final class TasksServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->bind(TaskRepository::class, EloquentTaskRepository::class);
        $this->app->bind(AccessGate::class, AuthContextAccessGate::class);
    }
}
