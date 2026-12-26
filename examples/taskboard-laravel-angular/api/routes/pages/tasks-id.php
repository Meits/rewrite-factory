<?php

declare(strict_types=1);

use App\Pages\TasksId\ShowTasksIdPageController;
use Illuminate\Support\Facades\Route;

Route::get('pages/tasks-id/{id}', ShowTasksIdPageController::class);
