<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Controller;

use OCA\MemoCheck\Exception\AiGateException;
use OCA\MemoCheck\Service\AiService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\DataResponse;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IUserSession;

/** FM-15 AI surface — all calls go through AiService's fail-closed gate. */
class AiApiController extends Controller {
	public function __construct(
		string $appName,
		IRequest $request,
		private readonly AiService $ai,
		private readonly IUserSession $session,
		private readonly IConfig $config,
	) {
		parent::__construct($appName, $request);
	}

	private function uid(): string {
		return (string)($this->session->getUser()?->getUID() ?? '');
	}

	/** Admin/user visibility: master switch, ack state, provider truth per feature. */
	#[NoAdminRequired]
	public function status(): DataResponse {
		return new DataResponse(['ok' => true] + $this->ai->status());
	}

	#[NoAdminRequired]
	public function submitJob(): DataResponse {
		$body = $this->request->getParams();
		$feature = (string)($body['feature'] ?? '');
		$pageUuid = (string)($body['pageUuid'] ?? '');
		$objectUuid = isset($body['objectUuid']) && is_string($body['objectUuid']) ? $body['objectUuid'] : null;
		try {
			// DD-01: the `ask` feature takes a question, not a page target —
			// context assembly is server-side behind the gauntlet.
			if ($feature === 'ask') {
				return new DataResponse($this->ai->ask($this->uid(), (string)($body['question'] ?? '')), 201);
			}
			return new DataResponse($this->ai->submit($this->uid(), $feature, $pageUuid, $objectUuid), 201);
		} catch (AiGateException $e) {
			return new DataResponse(['ok' => false, 'error' => $e->errorCode], $e->getHttpStatus());
		}
	}

	/**
	 * Admin AI settings (FM-15): master switch, explicit acknowledgement,
	 * per-feature flags, caps. Writes go through IConfig in the web
	 * process so the running workers see them immediately.
	 */
	public function updateSettings(): DataResponse {
		$body = $this->request->getParams();
		if (array_key_exists('masterEnabled', $body)) {
			$this->config->setAppValue('memocheck', 'ai_master', $body['masterEnabled'] ? '1' : '0');
		}
		if (!empty($body['acknowledge'])) {
			$this->config->setAppValue('memocheck', 'ai_ack', (new \DateTime())->format(\DateTime::ATOM));
		}
		if (is_array($body['features'] ?? null)) {
			foreach (AiService::FEATURES as $f) {
				if (array_key_exists($f, $body['features'])) {
					$this->config->setAppValue('memocheck', 'ai_feat_' . $f, $body['features'][$f] ? '1' : '0');
				}
			}
		}
		foreach (['userDailyCap' => 'ai_user_cap', 'instanceDailyBudget' => 'ai_instance_budget'] as $k => $cfg) {
			if (isset($body[$k]) && is_numeric($body[$k])) {
				$this->config->setAppValue('memocheck', $cfg, (string)max(0, (int)$body[$k]));
			}
		}
		return new DataResponse(['ok' => true] + $this->ai->status());
	}

	#[NoAdminRequired]
	public function jobStatus(int $id): DataResponse {
		try {
			return new DataResponse($this->ai->statusOf($this->uid(), $id));
		} catch (AiGateException $e) {
			return new DataResponse(['ok' => false, 'error' => $e->errorCode], $e->getHttpStatus());
		}
	}
}
