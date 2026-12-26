<?php

declare(strict_types=1);

namespace App\Tasks\Http\Requests;

use App\Tasks\Application\NewTask;
use App\Tasks\Application\TaskErrors;
use App\Tasks\Application\TaskInputValidator;
use LogicException;

final class CreateTaskRequest extends TaskRequest
{
    private ?NewTask $task = null;

    public function task(): NewTask
    {
        return $this->task ?? throw new LogicException('Запит не пройшов валідацію.');
    }

    protected function parse(array $body, TaskInputValidator $validator): ?TaskErrors
    {
        $result = $validator->forCreate($body);
        if ($result instanceof TaskErrors) {
            return $result;
        }
        $this->task = $result;

        return null;
    }
}
