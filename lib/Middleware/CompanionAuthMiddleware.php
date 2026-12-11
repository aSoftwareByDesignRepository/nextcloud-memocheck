<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Middleware;

use OCA\MemoCheck\Exception\CompanionLicenseException;
use OCA\MemoCheck\Exception\CompanionUnauthorizedException;
use OCA\MemoCheck\Service\AccessControlService;
use OCA\MemoCheck\Service\LicenseService;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Middleware;
use OCP\Authentication\Exceptions\InvalidTokenException;
use OCP\Authentication\Token\IProvider as ITokenProvider;
use OCP\IRequest;
use OCP\ISession;
use OCP\IUserManager;
use OCP\IUserSession;
use OCP\Security\Bruteforce\IThrottler;
use OCP\Security\Bruteforce\MaxDelayReached;
use Psr\Log\LoggerInterface;

/**
 * Companion API gate for /api/mobile/v1/* (SPEC.md FM-08/§5.15), adapted
 * from TicketCheck ClientLicenseMiddleware:
 *
 * - Requires Authorization Basic/Bearer AND an NC `app_password` session
 *   (token login). Cookie-only requests (or forged Authorization headers
 *   riding a web session) are rejected — the surface carries
 *   #[NoCSRFRequired], so the explicit credential is the only trust root.
 * - capabilities + bootstrap stay reachable without a seat so the app can
 *   render honest licensing state instead of a dead login screen.
 * - All other routes require: app access (access door) + active license +
 *   assigned seat. Stable codes: LICENSE_REQUIRED | EXPIRED |
 *   NO_MOBILE_SEAT | ROLE_DENIED.
 * - Scoped agent tokens (X-MemoCheck-Agent) never reach this surface —
 *   the agent routes live under /agent/v1 and are gated by
 *   AgentAuthMiddleware.
 */
class CompanionAuthMiddleware extends Middleware {
	private const PREFIX = '/api/mobile/v1';
	private const SEAT_EXEMPT = ['/api/mobile/v1/capabilities', '/api/mobile/v1/bootstrap'];

	public function __construct(
		private readonly IRequest $request,
		private readonly IUserSession $userSession,
		private readonly ISession $session,
		private readonly IUserManager $userManager,
		private readonly ITokenProvider $tokenProvider,
		private readonly IThrottler $throttler,
		private readonly LicenseService $license,
		private readonly AccessControlService $access,
		private readonly LoggerInterface $logger,
	) {
	}

	public function beforeController($controller, $methodName): void {
		$path = $this->normalizeApiPath((string)$this->request->getPathInfo());
		if (!$this->isCompanionPath($path)) {
			return;
		}

		$this->enforceExplicitBasicIdentity();

		if (!$this->usesAppPasswordAuth()) {
			// Cookie session alone (or forged Authorization without token
			// login) must never reach the companion surface.
			throw new CompanionUnauthorizedException('NOT_AUTHENTICATED');
		}

		$user = $this->userSession->getUser();
		if ($user === null) {
			throw new CompanionUnauthorizedException('NOT_AUTHENTICATED');
		}
		$uid = $user->getUID();

		// Access door: a user excluded from the app is excluded from its
		// companion surface (same uniform denial as the web door).
		if (!$this->access->canUseApp($uid)) {
			throw new CompanionLicenseException('ROLE_DENIED');
		}

		if (in_array($path, self::SEAT_EXEMPT, true)) {
			return;
		}

		$gate = $this->license->seatGateError($uid);
		if ($gate !== '') {
			throw new CompanionLicenseException(match ($gate) {
				'license_expired' => 'EXPIRED',
				'seat_required' => 'NO_MOBILE_SEAT',
				default => 'LICENSE_REQUIRED',
			});
		}
	}

	public function afterController($controller, $methodName, Response $response) {
		$path = $this->normalizeApiPath((string)$this->request->getPathInfo());
		if (!$this->isCompanionPath($path)) {
			return $response;
		}
		// BruteForceMiddleware may emit an HTML TooManyRequestsResponse;
		// companion clients must always parse JSON.
		if ($response->getStatus() === Http::STATUS_TOO_MANY_REQUESTS
			&& !($response instanceof JSONResponse)) {
			return $this->rateLimitedJson();
		}
		return $response;
	}

	public function afterException($controller, $methodName, \Exception $exception) {
		$path = $this->normalizeApiPath((string)$this->request->getPathInfo());
		if (!$this->isCompanionPath($path)) {
			throw $exception;
		}
		if ($exception instanceof MaxDelayReached) {
			return $this->rateLimitedJson();
		}
		if ($exception instanceof CompanionUnauthorizedException) {
			return $this->errorJson($exception->getErrorCode(), 'unauthorized', Http::STATUS_UNAUTHORIZED);
		}
		if ($exception instanceof CompanionLicenseException) {
			$code = $exception->getErrorCode();
			$status = $code === 'ROLE_DENIED' ? Http::STATUS_FORBIDDEN : Http::STATUS_PAYMENT_REQUIRED;
			return $this->errorJson($code, $code === 'ROLE_DENIED' ? 'forbidden' : 'payment_required', $status);
		}
		throw $exception;
	}

	private function rateLimitedJson(): JSONResponse {
		return $this->errorJson('RATE_LIMITED', 'rate_limited', Http::STATUS_TOO_MANY_REQUESTS);
	}

	private function errorJson(string $code, string $type, int $status): JSONResponse {
		return new JSONResponse([
			'ok' => false,
			'error' => ['code' => $code, 'type' => $type, 'message' => $code],
		], $status);
	}

	private function isCompanionPath(string $path): bool {
		return str_starts_with($path, self::PREFIX);
	}

	/**
	 * Proof of app-password client auth: (1) a well-formed Authorization
	 * header, and (2) the NC `app_password` session marker set by token
	 * login. Rejects cookie sessions and forged headers.
	 */
	private function usesAppPasswordAuth(): bool {
		if (!$this->hasValidAuthorizationHeader()) {
			return false;
		}
		$appPassword = $this->session->get('app_password');
		return is_string($appPassword) && $appPassword !== '';
	}

	private function hasValidAuthorizationHeader(): bool {
		$auth = trim((string)$this->request->getHeader('Authorization'));
		if ($auth === '') {
			return false;
		}
		$lower = strtolower($auth);
		if (str_starts_with($lower, 'basic ')) {
			return $this->basicCredentials() !== null;
		}
		if (str_starts_with($lower, 'bearer ')) {
			return trim(substr($auth, 7)) !== '';
		}
		return false;
	}

	/**
	 * Stale session cookies shadow `Authorization: Basic` — core resolves
	 * the cookie user before Basic auth. On the companion API the explicit
	 * credential is authoritative: when it resolves to a different user,
	 * the session is re-authenticated with it (throttled, `app_password`
	 * marker re-pinned for token passwords).
	 */
	private function enforceExplicitBasicIdentity(): void {
		$credentials = $this->basicCredentials();
		if ($credentials === null) {
			return;
		}
		[$loginName, $password] = $credentials;

		$sessionUser = $this->userSession->getUser();
		if ($sessionUser !== null
			&& mb_strtolower($sessionUser->getUID()) === mb_strtolower(
				$this->resolveCredentialUid($loginName, $password))) {
			return;
		}

		$remoteAddress = $this->request->getRemoteAddress();
		$this->throttler->sleepDelayOrThrowOnMax($remoteAddress, 'login');

		$ok = false;
		try {
			$ok = $this->userSession->login($loginName, $password);
			if (!$ok && filter_var($loginName, FILTER_VALIDATE_EMAIL)) {
				$users = $this->userManager->getByEmail($loginName);
				if (count($users) === 1) {
					$ok = $this->userSession->login($users[0]->getUID(), $password);
				}
			}
		} catch (\Exception $e) {
			$this->logger->debug('MemoCheck companion explicit credential login failed', [
				'exception' => $e,
			]);
			$ok = false;
		}
		if (!$ok || $this->userSession->getUser() === null) {
			$this->throttler->registerAttempt('login', $remoteAddress, ['user' => $loginName]);
			throw new CompanionUnauthorizedException('NOT_AUTHENTICATED');
		}

		if ($this->lookupToken($password) !== null) {
			$this->session->set('app_password', $password);
		}
	}

	/**
	 * Authoritative uid for the presented credential: an app-password token
	 * resolves to its owning user regardless of the claimed login name.
	 */
	private function resolveCredentialUid(string $loginName, string $password): string {
		$token = $this->lookupToken($password);
		if ($token !== null) {
			return $token->getUID();
		}
		$user = $this->userManager->get($loginName);
		return $user !== null ? $user->getUID() : $loginName;
	}

	private function lookupToken(string $password): ?\OCP\Authentication\Token\IToken {
		try {
			return $this->tokenProvider->getToken($password);
		} catch (InvalidTokenException) {
			return null;
		}
	}

	/**
	 * @return array{0: string, 1: string}|null [loginName, password]
	 */
	private function basicCredentials(): ?array {
		$auth = trim((string)$this->request->getHeader('Authorization'));
		if (!str_starts_with(strtolower($auth), 'basic ')) {
			return null;
		}
		$encoded = trim(substr($auth, 6));
		if ($encoded === '') {
			return null;
		}
		$decoded = base64_decode($encoded, true);
		if (!is_string($decoded) || !str_contains($decoded, ':')) {
			return null;
		}
		[$user, $password] = explode(':', $decoded, 2);
		if ($user === '' || $password === '') {
			return null;
		}
		return [$user, $password];
	}

	/**
	 * Resolve `..`/`%2e` and strip the app mount so gates cannot be skipped
	 * via path tricks.
	 */
	private function normalizeApiPath(string $pathInfo): string {
		$path = '/' . ltrim($pathInfo, '/');
		$path = (string)preg_replace('#/+#', '/', $path);
		foreach (['/index.php/apps/memocheck', '/apps/memocheck'] as $prefix) {
			if (str_starts_with($path, $prefix)) {
				$path = substr($path, strlen($prefix)) ?: '/';
				break;
			}
		}
		return $path;
	}
}
