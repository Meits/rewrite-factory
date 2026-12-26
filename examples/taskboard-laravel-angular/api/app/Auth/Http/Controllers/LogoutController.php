<?php

declare(strict_types=1);

namespace App\Auth\Http\Controllers;

use App\Auth\Application\SessionTokens;
use Illuminate\Http\JsonResponse;
use Symfony\Component\HttpFoundation\Cookie;

final class LogoutController
{
    public function __invoke(): JsonResponse
    {
        $expired = Cookie::create(
            SessionTokens::COOKIE_NAME,
            '',
            1,
            '/',
            null,
            null,
            true,
            false,
            Cookie::SAMESITE_LAX,
        );

        return response()->json(['ok' => true])->withCookie($expired);
    }
}
