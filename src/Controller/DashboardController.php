<?php

declare(strict_types=1);

namespace App\Controller;

use App\Config\AppConfig;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

use function file_get_contents;
use function is_file;

/**
 * Serves the static dashboard SPA shell when `/` hits Symfony's front
 * controller (e.g. under PHP's built-in dev server `php -S 0.0.0.0:8000 -t public`,
 * which prefers `index.php` over `index.html`). In Docker/nginx, nginx serves
 * `public/index.html` directly before reaching PHP.
 */
final class DashboardController
{
    public function __construct(private readonly AppConfig $config)
    {
    }

    #[Route('/', name: 'dashboard_index', methods: ['GET'])]
    public function index(): Response
    {
        $path = $this->config->projectRoot . '/public/index.html';
        if (!is_file($path)) {
            return new Response('Dashboard index.html not found.', 500);
        }

        $html = file_get_contents($path);
        if ($html === false) {
            return new Response('Unable to read dashboard index.html.', 500);
        }

        return new Response($html, 200, ['Content-Type' => 'text/html; charset=utf-8']);
    }
}
