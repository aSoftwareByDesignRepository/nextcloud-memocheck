<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Controller;

use OCA\MemoCheck\Service\ConflictException;
use OCA\MemoCheck\Service\ImportService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\DataResponse;
use OCP\IL10N;
use OCP\IRequest;
use OCP\IUserSession;
use OCP\Lock\LockedException;

/** FM-10 import batches: dry-run → commit → one-action undo. */
class ImportApiController extends Controller {
	private const MAX_ZIP_B64 = 343597384; // ~256 MiB raw

	public function __construct(
		string $appName,
		IRequest $request,
		private readonly ImportService $imports,
		private readonly IUserSession $session,
		private readonly IL10N $l,
	) {
		parent::__construct($appName, $request);
	}

	private function uid(): string {
		return (string)($this->session->getUser()?->getUID() ?? '');
	}

	private function respond(array $r, int $okStatus = 200): DataResponse {
		if (($r['success'] ?? false)) {
			return new DataResponse(['ok' => true] + $r, $okStatus);
		}
		return new DataResponse(['ok' => false, 'error' => $r['error'] ?? 'error', 'message' => $r['message'] ?? '', 'errors' => $r['errors'] ?? []], (int)($r['status'] ?? 400));
	}

	/**
	 * Commit guard (OT-03/OT-04 hardening, 2026-12-11): structural writes
	 * during a commit (marker/order files via putContentCas, newFile create
	 * branch) throw ConflictException/LockedException when a file lock is
	 * held longer than the bounded retry window. Uncaught, that reached the
	 * client as a bare `{"s":500}` — reproduced live in notion-import-smoke
	 * (bundle commit, ".mmbook.json is locked", shared instance under load).
	 * Map it to the app's honest error shape instead: 409 + named reason +
	 * what to do. Other throwables are programming errors and still bubble.
	 * Note ConflictException drops the LockedException previous, so the
	 * locked case is detected by the NC lock message ("…is locked").
	 */
	private function commitGuard(callable $commit): DataResponse {
		try {
			return $this->respond($commit(), 201);
		} catch (LockedException $e) {
			return $this->lockedResponse();
		} catch (ConflictException $e) {
			if (str_contains($e->getMessage(), 'is locked')) {
				return $this->lockedResponse();
			}
			return new DataResponse([
				'ok' => false,
				'error' => 'conflict',
				'message' => $this->l->t('The import could not finish because the content changed underneath it. Nothing was recorded as committed — check the target notebook, then try the same import again.'),
				'errors' => [],
			], 409);
		}
	}

	/**
	 * Dry-run guard (OT-03/OT-04 re-check 2026-12-11): a dry run is
	 * read-shaped for the user, but the collision check inside the
	 * service calls NotebookService::listNotebooks(), which reconciles
	 * (writes) markers on read. Under lock contention that throws the
	 * same ConflictException/LockedException the commit guard maps —
	 * uncaught in a dry run it reached the client as a bare 500
	 * (reproduced live: bundle dry-run, ".mmbook.json is locked").
	 * Map it to the same honest 409 shape; a dry run wrote nothing to
	 * user storage by design, so "try again" is always safe here.
	 */
	private function dryRunGuard(callable $dry): DataResponse {
		try {
			return $this->respond($dry());
		} catch (LockedException $e) {
			return $this->lockedResponse();
		} catch (ConflictException $e) {
			if (str_contains($e->getMessage(), 'is locked')) {
				return $this->lockedResponse();
			}
			return new DataResponse([
				'ok' => false,
				'error' => 'conflict',
				'message' => $this->l->t('The import check could not finish because the content changed underneath it. Nothing was imported — check the target notebook, then try the same import again.'),
				'errors' => [],
			], 409);
		}
	}

	private function lockedResponse(): DataResponse {
		return new DataResponse([
			'ok' => false,
			'error' => 'locked',
			'message' => $this->l->t('The import could not finish because your files are busy in another request. Nothing was recorded as committed — check the target notebook, wait a moment, then try the same import again.'),
			'errors' => [],
		], 409);
	}

	#[NoAdminRequired]
	public function dryRunMmx(): DataResponse {
		$base64 = (string)($this->request->getParam('base64') ?? '');
		if ($base64 === '' || strlen($base64) > self::MAX_ZIP_B64) {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => $this->l->t('Import data is missing or too large.')], 422);
		}
		$data = base64_decode($base64, true);
		if (!is_string($data) || $data === '') {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => $this->l->t('Import data is invalid.')], 422);
		}
		return $this->dryRunGuard(fn() => $this->imports->dryRunMmx($this->uid(), $data));
	}

	#[NoAdminRequired]
	public function commitMmx(): DataResponse {
		$b = $this->request->getParams();
		return $this->commitGuard(fn() => $this->imports->commitMmx(
			$this->uid(),
			(string)($b['batchUuid'] ?? ''),
			(string)($b['decision'] ?? 'new'),
			isset($b['newTitle']) && is_string($b['newTitle']) ? $b['newTitle'] : null,
			isset($b['targetNotebookUuid']) && is_string($b['targetNotebookUuid']) ? $b['targetNotebookUuid'] : null,
		));
	}

	#[NoAdminRequired]
	public function dryRunMarkdown(): DataResponse {
		$files = $this->request->getParam('files');
		if (!is_array($files)) {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => 'files[] is required.'], 422);
		}
		return $this->dryRunGuard(fn() => $this->imports->dryRunMarkdown($this->uid(), $files));
	}

	#[NoAdminRequired]
	public function commitMarkdown(): DataResponse {
		$b = $this->request->getParams();
		return $this->commitGuard(fn() => $this->imports->commitMarkdown(
			$this->uid(),
			(string)($b['batchUuid'] ?? ''),
			(string)($b['notebookUuid'] ?? ''),
			(string)($b['sectionUuid'] ?? ''),
		));
	}

	#[NoAdminRequired]
	public function dryRunNotion(): DataResponse {
		$base64 = (string)($this->request->getParam('base64') ?? '');
		if ($base64 === '' || strlen($base64) > self::MAX_ZIP_B64) {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => $this->l->t('Import data is missing or too large.')], 422);
		}
		$data = base64_decode($base64, true);
		if (!is_string($data) || $data === '') {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => $this->l->t('Import data is invalid.')], 422);
		}
		return $this->dryRunGuard(fn() => $this->imports->dryRunNotion($this->uid(), $data));
	}

	#[NoAdminRequired]
	public function commitNotion(): DataResponse {
		$b = $this->request->getParams();
		return $this->commitGuard(fn() => $this->imports->commitNotion(
			$this->uid(),
			(string)($b['batchUuid'] ?? ''),
			(string)($b['decision'] ?? 'new'),
			isset($b['newTitle']) && is_string($b['newTitle']) ? $b['newTitle'] : null,
			isset($b['targetNotebookUuid']) && is_string($b['targetNotebookUuid']) ? $b['targetNotebookUuid'] : null,
		));
	}

	#[NoAdminRequired]
	public function dryRunBundle(): DataResponse {
		$base64 = (string)($this->request->getParam('base64') ?? '');
		if ($base64 === '' || strlen($base64) > self::MAX_ZIP_B64) {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => $this->l->t('Import data is missing or too large.')], 422);
		}
		$data = base64_decode($base64, true);
		if (!is_string($data) || $data === '') {
			return new DataResponse(['ok' => false, 'error' => 'invalid_document', 'message' => $this->l->t('Import data is invalid.')], 422);
		}
		return $this->dryRunGuard(fn() => $this->imports->dryRunBundle($this->uid(), $data));
	}

	#[NoAdminRequired]
	public function commitBundle(): DataResponse {
		$b = $this->request->getParams();
		return $this->commitGuard(fn() => $this->imports->commitBundle(
			$this->uid(),
			(string)($b['batchUuid'] ?? ''),
			(string)($b['decision'] ?? 'new'),
			isset($b['newTitle']) && is_string($b['newTitle']) ? $b['newTitle'] : null,
			isset($b['targetNotebookUuid']) && is_string($b['targetNotebookUuid']) ? $b['targetNotebookUuid'] : null,
		));
	}

	#[NoAdminRequired]
	public function batchReport(string $batchUuid): DataResponse {
		return $this->respond($this->imports->batchReport($this->uid(), $batchUuid));
	}

	#[NoAdminRequired]
	public function undoBatch(string $batchUuid): DataResponse {
		return $this->respond($this->imports->undo($this->uid(), $batchUuid));
	}
}
