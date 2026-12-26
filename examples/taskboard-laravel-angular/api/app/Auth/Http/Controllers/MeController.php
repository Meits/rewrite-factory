<?php

declare(strict_types=1);

namespace App\Auth\Http\Controllers;

use App\Auth\Http\Middleware\RequireUser;
use App\Auth\Http\Resources\UserResource;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

final class MeController
{
    public function __invoke(Request $request): JsonResponse
    {
        $user = RequireUser::userOf($request);
        if ($user === null) {
            return RequireUser::unauthorized();
        }

        return (new UserResource($user))->response();
    }
}
