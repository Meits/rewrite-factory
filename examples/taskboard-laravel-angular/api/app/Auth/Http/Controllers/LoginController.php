<?php

declare(strict_types=1);

namespace App\Auth\Http\Controllers;

use App\Auth\Application\LoginUser;
use App\Auth\Application\SessionTokens;
use App\Auth\Http\Requests\LoginRequest;
use App\Auth\Http\Resources\UserResource;
use Illuminate\Http\JsonResponse;
use Symfony\Component\HttpFoundation\Cookie;

final readonly class LoginController
{
    public function __construct(private LoginUser $login) {}

    public function __invoke(LoginRequest $request): JsonResponse
    {
        $grant = ($this->login)($request->credentials());
        if ($grant === null) {
            return response()->json(['error' => 'Невірна пошта або пароль'], 401);
        }

        $cookie = Cookie::create(
            SessionTokens::COOKIE_NAME,
            $grant->token,
            time() + SessionTokens::TTL_SECONDS,
            '/',
            null,
            null,
            true,
            false,
            Cookie::SAMESITE_LAX,
        );

        return (new UserResource($grant->user))->response()->withCookie($cookie);
    }
}
