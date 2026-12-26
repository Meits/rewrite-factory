<?php

declare(strict_types=1);

namespace App\Auth\Application;

final readonly class LoginUser
{
    public function __construct(
        private UserDirectory $users,
        private PasswordVerifier $passwords,
        private SessionTokens $tokens,
    ) {}

    public function __invoke(Credentials $credentials): ?SessionGrant
    {
        $stored = $this->users->findByEmail($credentials->email);
        if ($stored === null || ! $this->passwords->verify($credentials->password, $stored->passwordHash)) {
            return null;
        }

        return new SessionGrant($stored->user, $this->tokens->issue($stored->user->id));
    }
}
