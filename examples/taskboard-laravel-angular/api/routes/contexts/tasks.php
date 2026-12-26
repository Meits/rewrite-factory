<?php

declare(strict_types=1);

use App\Tasks\Http\Controllers\CreateTaskController;
use App\Tasks\Http\Controllers\ListTasksController;
use App\Tasks\Http\Controllers\ShowTaskController;
use App\Tasks\Http\Controllers\UpdateTaskController;
use App\Tasks\Http\Middleware\RequireSession;
use App\Tasks\Http\Middleware\ResolveTask;
use App\Tasks\Infrastructure\TasksServiceProvider;
use Illuminate\Support\Facades\Route;

app()->register(TasksServiceProvider::class);

Route::middleware(RequireSession::class)->group(static function (): void {
    Route::get('tasks', ListTasksController::class);
    Route::post('tasks', CreateTaskController::class);

    Route::middleware(ResolveTask::class)->group(static function (): void {
        Route::get('tasks/{id}', ShowTaskController::class);
        Route::patch('tasks/{id}', UpdateTaskController::class);
    });
});
