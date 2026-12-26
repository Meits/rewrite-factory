<?php

declare(strict_types=1);

namespace App\Tasks\Http\Requests;

use App\Tasks\Application\TaskChanges;
use App\Tasks\Application\TaskErrors;
use App\Tasks\Application\TaskInputValidator;
use LogicException;

final class UpdateTaskRequest extends TaskRequest
{
    private ?TaskChanges $changes = null;

    public function changes(): TaskChanges
    {
        return $this->changes ?? throw new LogicException('Запит не пройшов валідацію.');
    }

    protected function parse(array $body, TaskInputValidator $validator): ?TaskErrors
    {
        $result = $validator->forUpdate($body);
        if ($result instanceof TaskErrors) {
            return $result;
        }
        $this->changes = $result;

        return null;
    }
}
