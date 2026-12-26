<?php

declare(strict_types=1);

use App\Auth\Http\Controllers\LoginController;
use App\Auth\Http\Controllers\LogoutController;
use App\Auth\Http\Controllers\MeController;
use App\Auth\Http\Middleware\RequireUser;
use App\Auth\Infrastructure\AuthServiceProvider;
use Illuminate\Support\Facades\Route;

app()->register(AuthServiceProvider::class);

Route::post('auth/login', LoginController::class);
Route::post('auth/logout', LogoutController::class);
Route::get('me', MeController::class)->middleware(RequireUser::class);
