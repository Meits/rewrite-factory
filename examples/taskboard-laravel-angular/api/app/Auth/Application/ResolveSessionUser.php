<?php

declare(strict_types=1);

namespace App\Auth\Application;

final readonly class ResolveSessionUser
{
    public function __construct(
        private UserDirectory $users,
        private SessionTokens $tokens,
    ) {}

    public function __invoke(?string $token): ?AuthenticatedUser
    {
        $userId = $this->tokens->userIdFrom($token);

        return $userId === null ? null : $this->users->findById($userId);
    }
}
