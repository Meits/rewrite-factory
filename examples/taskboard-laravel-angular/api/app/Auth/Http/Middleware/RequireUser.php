<?php

declare(strict_types=1);

namespace App\Auth\Http\Middleware;

use App\Auth\Application\AuthenticatedUser;
use App\Auth\Application\ResolveSessionUser;
use App\Auth\Application\SessionTokens;
use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/** 401 без чинної сесії; користувач лежить в атрибуті запиту (див. {@see self::userOf()}). */
final readonly class RequireUser
{
    private const ATTRIBUTE = 'auth.user';

    public function __construct(private ResolveSessionUser $resolveUser) {}

    public static function userOf(Request $request): ?AuthenticatedUser
    {
        $user = $request->attributes->get(self::ATTRIBUTE);

        return $user instanceof AuthenticatedUser ? $user : null;
    }

    public static function unauthorized(): JsonResponse
    {
        return response()->json(['error' => 'Потрібен вхід'], 401);
    }

    public function handle(Request $request, Closure $next): Response
    {
        $cookie = $request->cookie(SessionTokens::COOKIE_NAME);
        $user = ($this->resolveUser)(is_string($cookie) ? $cookie : null);
        if ($user === null) {
            return self::unauthorized();
        }
        $request->attributes->set(self::ATTRIBUTE, $user);

        /** @var Response */
        return $next($request);
    }
}
