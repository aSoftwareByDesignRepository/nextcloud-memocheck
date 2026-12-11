<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCP\App\IAppManager;
use OCP\IURLGenerator;

/**
 * FM-12 reference cards: outbound links to sibling/family objects.
 * Cards store {cardType,foreignId,displayLabel,urlSnapshot,linkedAt,linkedBy};
 * the foreign system stays sole master. Server builds urlSnapshot — clients
 * never submit URLs. Availability is probed through isEnabledForUser and
 * collapses to a uniform 'unavailable' (no existence/leak oracle).
 */
final class ReferenceCardService {
	/** cardType => [appId, url template with {id} sentinel] */
	private const SIBLINGS = [
		'calendar-event' => ['calendar', ''],
		'tasks-task' => ['tasks', ''],
		'deck-card' => ['deck', ''],
		'ticketcheck-ticket' => ['ticketcheck', 'tickets/{id}'],
		'customercheck-company' => ['customercheck', 'companies/{id}'],
		'customercheck-contact' => ['customercheck', 'contacts/{id}'],
		'projectcheck-project' => ['projectcheck', 'projects/{id}'],
	];
	private const ID_RE = '/^[A-Za-z0-9_.:-]{1,200}$/';

	public function __construct(
		private IAppManager $appManager,
		private IURLGenerator $urlGenerator,
	) {
	}

	/** @return list<string> */
	public function cardTypes(): array {
		return array_keys(self::SIBLINGS);
	}

	/**
	 * Build a card payload server-side. Returns errors on unknown type or
	 * malformed foreign id. Sibling-app absence does NOT block creation —
	 * the card stores an honest snapshot and resolves 'unavailable' at render.
	 * @return array{ok:bool,data?:array,errors?:list<string>}
	 */
	public function buildCard(string $uid, string $cardType, string $foreignId, string $displayLabel): array {
		$errors = [];
		if (!isset(self::SIBLINGS[$cardType])) $errors[] = 'cardType: unknown sibling type';
		if (!preg_match(self::ID_RE, $foreignId)) $errors[] = 'foreignId: 1..200 of [A-Za-z0-9_.:-]';
		if ($displayLabel === '' || mb_strlen($displayLabel) > 300) $errors[] = 'displayLabel: 1..300 chars';
		if ($errors !== []) return ['ok' => false, 'errors' => $errors];
		[$appId, $template] = self::SIBLINGS[$cardType];
		$url = '';
		try {
			$url = $this->urlGenerator->linkTo($appId, str_replace('{id}', rawurlencode($foreignId), $template));
		} catch (\Throwable) {
			$url = '/apps/' . $appId . '/' . str_replace('{id}', rawurlencode($foreignId), $template);
		}
		return ['ok' => true, 'data' => [
			'cardType' => $cardType,
			'foreignId' => $foreignId,
			'displayLabel' => $displayLabel,
			'urlSnapshot' => $url,
			'linkedAt' => gmdate('c'),
			'linkedBy' => $uid,
		]];
	}

	/**
	 * Resolve a stored card: sibling app enabled → ok + url; otherwise a
	 * uniform 'unavailable' — never whether the foreign object exists.
	 * @return array{state:string,url?:string}
	 */
	public function resolveState(array $cardData): array {
		$cardType = is_string($cardData['cardType'] ?? null) ? $cardData['cardType'] : '';
		if (!isset(self::SIBLINGS[$cardType])) return ['state' => 'unavailable'];
		$appId = self::SIBLINGS[$cardType][0];
		if (!$this->appManager->isEnabledForUser($appId)) return ['state' => 'unavailable'];
		$url = is_string($cardData['urlSnapshot'] ?? null) ? $cardData['urlSnapshot'] : '';
		return ['state' => 'ok', 'url' => $url];
	}
}
