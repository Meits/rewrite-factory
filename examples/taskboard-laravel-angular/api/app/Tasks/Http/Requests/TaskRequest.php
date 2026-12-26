<?php

declare(strict_types=1);

namespace App\Tasks\Http\Requests;

use App\Tasks\Application\TaskErrors;
use App\Tasks\Application\TaskInputValidator;
use App\Tasks\Http\Responses\ApiError;
use Illuminate\Contracts\Validation\Validator;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Http\Exceptions\HttpResponseException;

/**
 * Тіло читається з сирого JSON, а не з `$request->input()`: глобальні TrimStrings і
 * ConvertEmptyStringsToNull змінили б значення до перевірки. Невалідний JSON або не обʼєкт — порожнє тіло.
 */
abstract class TaskRequest extends FormRequest
{
    /** @return array<string, never> */
    public function rules(): array
    {
        return [];
    }

    /** @return list<callable(Validator): void> */
    public function after(): array
    {
        return [function (Validator $validator): void {
            $errors = $this->parse($this->body(), new TaskInputValidator);
            foreach ($errors->messages ?? [] as $field => $message) {
                $validator->errors()->add($field, $message);
            }
        }];
    }

    /**
     * Зберігає розібраний результат у підкласі; повертає помилки або null.
     *
     * @param  array<array-key, mixed>  $body
     */
    abstract protected function parse(array $body, TaskInputValidator $validator): ?TaskErrors;

    /** @return array<array-key, mixed> */
    private function body(): array
    {
        $decoded = json_decode($this->getContent(), true);

        return is_array($decoded) && ! array_is_list($decoded) ? $decoded : [];
    }

    protected function failedValidation(Validator $validator): never
    {
        $errors = [];
        foreach ($validator->errors()->messages() as $field => $messages) {
            $errors[$field] = $messages[0];
        }

        throw new HttpResponseException(ApiError::invalid($errors));
    }
}
