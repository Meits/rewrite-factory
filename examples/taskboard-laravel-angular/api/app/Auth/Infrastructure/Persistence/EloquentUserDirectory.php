<?php

declare(strict_types=1);

namespace App\Auth\Infrastructure\Persistence;

use App\Auth\Application\AuthenticatedUser;
use App\Auth\Application\StoredUser;
use App\Auth\Application\UserDirectory;

final class EloquentUserDirectory implements UserDirectory
{
    public function findByEmail(string $email): ?StoredUser
    {
        $row = User::query()->where('email', $email)->first();
        if ($row === null) {
            return null;
        }

        return new StoredUser($this->toUser($row), $this->text($row, 'password_hash'));
    }

    public function findById(int $id): ?AuthenticatedUser
    {
        $row = User::query()->find($id);

        return $row === null ? null : $this->toUser($row);
    }

    private function toUser(User $row): AuthenticatedUser
    {
        return new AuthenticatedUser(
            $this->integer($row, 'id'),
            $this->text($row, 'email'),
            $this->text($row, 'name'),
        );
    }

    private function text(User $row, string $column): string
    {
        $value = $row->getAttribute($column);

        return is_scalar($value) ? (string) $value : '';
    }

    private function integer(User $row, string $column): int
    {
        $value = $row->getAttribute($column);

        return is_numeric($value) ? (int) $value : 0;
    }
}
