<?php

declare(strict_types=1);

namespace App\Config;

use RuntimeException;

use function base64_decode;
use function base64_encode;
use function hash;
use function openssl_decrypt;
use function openssl_encrypt;
use function random_bytes;
use function str_repeat;
use function str_starts_with;
use function strlen;
use function substr;

use const OPENSSL_RAW_DATA;

/**
 * Encrypts sensitive shared settings (such as the GitLab sync token) at rest
 * using APP_SECRET via AES-256-GCM, and produces safe masked previews for UI
 * display so raw tokens are never returned to browsers.
 */
final class SecretCipher
{
    private const CIPHER = 'aes-256-gcm';
    private const PREFIX = 'enc:v1:';
    private const IV_LENGTH = 12;
    private const TAG_LENGTH = 16;

    private readonly string $key;

    public function __construct(string $appSecret)
    {
        $material = $appSecret !== '' ? $appSecret : 'cr-dashboard-default-fallback-secret';
        $this->key = hash('sha256', 'cr-dashboard-settings-key:' . $material, true);
    }

    public static function mask(string $secret): string
    {
        if ($secret === '') {
            return '';
        }

        $length = strlen($secret);
        if ($length <= 4) {
            return str_repeat('•', $length);
        }

        return '••••' . substr($secret, -4);
    }

    public function encrypt(string $plaintext): string
    {
        if ($plaintext === '') {
            return '';
        }

        $iv = random_bytes(self::IV_LENGTH);
        $tag = '';
        $ciphertext = openssl_encrypt(
            $plaintext,
            self::CIPHER,
            $this->key,
            OPENSSL_RAW_DATA,
            $iv,
            $tag,
            '',
            self::TAG_LENGTH,
        );
        if ($ciphertext === false || strlen($tag) !== self::TAG_LENGTH) {
            throw new RuntimeException('Failed to encrypt setting secret.');
        }

        return self::PREFIX . base64_encode($iv . $tag . $ciphertext);
    }

    public function decrypt(string $stored): string
    {
        if ($stored === '') {
            return '';
        }
        if (!str_starts_with($stored, self::PREFIX)) {
            return $stored;
        }

        $raw = base64_decode(substr($stored, strlen(self::PREFIX)), true);
        if ($raw === false || strlen($raw) < self::IV_LENGTH + self::TAG_LENGTH) {
            return '';
        }

        $iv = substr($raw, 0, self::IV_LENGTH);
        $tag = substr($raw, self::IV_LENGTH, self::TAG_LENGTH);
        $ciphertext = substr($raw, self::IV_LENGTH + self::TAG_LENGTH);

        $plaintext = openssl_decrypt(
            $ciphertext,
            self::CIPHER,
            $this->key,
            OPENSSL_RAW_DATA,
            $iv,
            $tag,
        );

        return $plaintext === false ? '' : $plaintext;
    }
}
