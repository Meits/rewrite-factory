<?php

declare(strict_types=1);

namespace App\Auth\Http\Requests;

use App\Auth\Application\Credentials;
use App\Auth\Http\Rules\NonEmptyString;
use Illuminate\Contracts\Validation\Validator;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Http\Exceptions\HttpResponseException;

final class LoginRequest extends FormRequest
{
    /** @return array<string, list<NonEmptyString>> */
    public function rules(): array
    {
        return [
            'email' => [new NonEmptyString('Вкажіть пошту')],
            'password' => [new NonEmptyString('Вкажіть пароль')],
        ];
    }

    /**
     * Тіло читається сирим: TrimStrings і ConvertEmptyStringsToNull змінили б пароль і пошту, а оригінал бере їх як є.
     *
     * @return array<string, mixed>
     */
    public function validationData(): array
    {
        $body = json_decode($this->getContent(), true);

        if (! is_array($body) || array_is_list($body)) {
            return [];
        }

        $data = [];
        foreach ($body as $key => $value) {
            $data[(string) $key] = $value;
        }

        return $data;
    }

    public function credentials(): Credentials
    {
        $data = $this->validationData();
        $email = $data['email'] ?? '';
        $password = $data['password'] ?? '';

        return new Credentials(is_string($email) ? $email : '', is_string($password) ? $password : '');
    }

    protected function failedValidation(Validator $validator): never
    {
        $errors = [];
        foreach ($validator->errors()->messages() as $field => $messages) {
            $errors[$field] = $messages[0];
        }

        throw new HttpResponseException(response()->json(['errors' => $errors], 422));
    }
}
