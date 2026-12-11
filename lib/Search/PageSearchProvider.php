<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Search;

use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Service\NotebookService;
use OCP\IL10N;
use OCP\IURLGenerator;
use OCP\IUser;
use OCP\Search\IProvider;
use OCP\Search\ISearchQuery;
use OCP\Search\SearchResult;
use OCP\Search\SearchResultEntry;

/**
 * Unified search surface (SPEC.md FM-12): page titles and content the
 * searcher may actually open. NotebookService::search is the visibility
 * authority (it resolves each hit through live Files permissions), so
 * filtered results can never leak a page the user cannot read. Any
 * failure degrades to an empty complete result — unified search must
 * never 500 the platform endpoint or act as an existence oracle.
 */
class PageSearchProvider implements IProvider
{
	private const MAX_RESULTS = 10;

	public function __construct(
		private readonly NotebookService $notebooks,
		private readonly IURLGenerator $urlGenerator,
		private readonly IL10N $l10n,
	) {
	}

	public function getId(): string
	{
		return Application::APP_ID . '_pages';
	}

	public function getName(): string
	{
		return $this->l10n->t('MemoCheck pages');
	}

	public function getOrder(string $route, array $routeParameters): ?int
	{
		return str_starts_with($route, 'memocheck.') ? 0 : 25;
	}

	public function search(IUser $user, ISearchQuery $query): SearchResult
	{
		$term = trim($query->getTerm());
		if ($term === '' || mb_strlen($term) > 200) {
			return SearchResult::complete($this->getName(), []);
		}

		try {
			$matches = $this->notebooks->search($user->getUID(), $term);
		} catch (\Throwable) {
			return SearchResult::complete($this->getName(), []);
		}

		$icon = $this->urlGenerator->getAbsoluteURL(
			$this->urlGenerator->imagePath(Application::APP_ID, 'app-dark.svg')
		);
		$entries = [];
		foreach (array_slice($matches, 0, self::MAX_RESULTS) as $hit) {
			$uuid = (string)($hit['uuid'] ?? '');
			if ($uuid === '') {
				continue;
			}
			$entries[] = new SearchResultEntry(
				$icon,
				(string)($hit['title'] ?? $uuid),
				$this->l10n->t('MemoCheck page'),
				$this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $uuid]),
				'',
				true
			);
		}

		return SearchResult::complete($this->getName(), $entries);
	}
}
