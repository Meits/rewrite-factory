<?php

declare(strict_types=1);

use App\Pages\TasksIdEdit\ShowTasksIdEditPageController;
use Illuminate\Support\Facades\Route;

Route::get('pages/tasks-id-edit/{id}', ShowTasksIdEditPageController::class);
