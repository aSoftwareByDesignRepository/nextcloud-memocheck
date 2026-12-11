<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Middleware;

use OCA\MemoCheck\Exception\AccessDeniedException;
use OCA\MemoCheck\Service\AccessControlService;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\NotFoundResponse;
use OCP\AppFramework\Http\RedirectResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Middleware;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;

/**
 * Access-door enforcement (SPEC.md FM-13). Every MemoCheck controller is
 * gated: a user the door excludes gets the app's uniform not_found surface
 * — the denied response never distinguishes "door closed" from "no such
 * thing" (no existence oracle).
 */
class AccessDoorMiddleware extends Middleware {
	public function __construct(
		private IUserSession $userSession,
		private AccessControlService $access,
		private IRequest $request,
		private IURLGenerator $urlGenerator,
	) {
	}

	public function beforeController($controller, $methodName): void {
		$class = is_object($controller) ? get_class($controller) : '';
		if (!str_starts_with($class, 'OCA\\MemoCheck\\Controller\\')) {
			return;
		}
		$user = $this->userSession->getUser();
		if ($user === null) {
			return; // unauthenticated requests are handled by the framework login flow
		}
		if ($this->access->canUseApp($user->getUID())) {
			return;
		}
		throw new AccessDeniedException();
	}

	public function afterException($controller, $methodName, \Exception $exception): Response {
		if (!$exception instanceof AccessDeniedException) {
			throw $exception;
		}
		$class = is_object($controller) ? get_class($controller) : '';
		if (str_contains($class, 'PageController')) {
			return new NotFoundResponse();
		}
		return new JSONResponse([
			'ok' => false,
			'success' => false,
			'error' => 'not_found',
			'message' => 'Not found.',
			'fields' => (object)[],
		], 404);
	}
}
