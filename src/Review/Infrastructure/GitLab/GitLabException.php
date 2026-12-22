<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

use RuntimeException;
use Throwable;

final class GitLabException extends RuntimeException
{
    public function __construct(
        string $message = '',
        private readonly null|int $statusCode = null,
        private readonly bool $transportError = false,
        null|Throwable $previous = null,
    ) {
        parent::__construct($message, $statusCode ?? 0, $previous);
    }

    public static function httpError(int $statusCode, string $message): self
    {
        return new self($message, $statusCode, false);
    }

    public static function transportError(string $message, null|Throwable $previous = null): self
    {
        return new self($message, 0, true, $previous);
    }

    public function statusCode(): null|int
    {
        return $this->statusCode;
    }

    public function isTransportError(): bool
    {
        return $this->transportError;
    }
}
