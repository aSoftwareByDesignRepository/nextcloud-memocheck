<?php

declare(strict_types=1);

namespace OCA\MemoCheck\AppInfo;

use OCP\Lock\ILockingProvider;
use OCP\App\IAppManager;
use OCA\MemoCheck\Service\UpgradeBackupService;
use OCA\MemoCheck\Repair\BackupBeforeUpdate;
use OCA\MemoCheck\Repair\EnsureAgentTables;
use OCA\MemoCheck\Repair\EnsureAiTables;
use OCA\MemoCheck\Repair\EnsureImportTables;
use OCA\MemoCheck\Repair\UninstallAgentTables;
use OCP\Files\IRootFolder;
use OCA\MemoCheck\Dashboard\RecentPagesWidget;
use OCA\MemoCheck\Middleware\AccessDoorMiddleware;
use OCA\MemoCheck\Notification\Notifier;
use OCA\MemoCheck\Repair\UninstallDropTables;
use OCA\MemoCheck\Search\PageSearchProvider;
use OCA\MemoCheck\Service\AccessControlService;
use OCA\MemoCheck\Support\NavGate;
use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCA\MemoCheck\Repair\VerifyDeployedTree;

class Application extends App implements IBootstrap {
	public const APP_ID = 'memocheck';

	public function __construct(array $urlParams = []) {
		parent::__construct(self::APP_ID, $urlParams);
	}

	public function register(IRegistrationContext $context): void {
		$context->registerService(VerifyDeployedTree::class, function ($c): VerifyDeployedTree {
			return new VerifyDeployedTree();
		});
		$context->registerNotifierService(Notifier::class);
		$context->registerDashboardWidget(RecentPagesWidget::class);
		$context->registerSearchProvider(PageSearchProvider::class);
		$context->registerMiddleware(AccessDoorMiddleware::class);

		// Repair-step DI contract: every <repair-steps> class in info.xml is
		// registered explicitly — autowiring is not enough during occ upgrade
		// (arbeitszeitcheck 1.4.1 fatality class).
		$context->registerService(UninstallDropTables::class, function ($c): UninstallDropTables {
			return new UninstallDropTables(
				$c->get(\OCP\IDBConnection::class),
				$c->get(\OCP\IConfig::class),
				$c->get(IRootFolder::class),
			);
		});
		$context->registerService(UpgradeBackupService::class, function ($c): UpgradeBackupService {
			return new UpgradeBackupService(
				$c->get(\OCP\IDBConnection::class),
				$c->get(\OCP\IConfig::class),
				$c->get(IRootFolder::class),
				$c->get(IAppManager::class),
				$c->get(ILockingProvider::class),
				$c->get(\Psr\Log\LoggerInterface::class),
			);
		});

		$context->registerService(BackupBeforeUpdate::class, function ($c): BackupBeforeUpdate {
			return new BackupBeforeUpdate(
				$c->get(UpgradeBackupService::class),
			);
		});
		$context->registerService(EnsureAgentTables::class, function ($c): EnsureAgentTables {
			return new EnsureAgentTables(
				$c->get(\OCP\IDBConnection::class),
			);
		});
		$context->registerService(EnsureAiTables::class, function ($c): \OCA\MemoCheck\Repair\EnsureAiTables {
			return new EnsureAiTables(
				$c->get(\OCP\IDBConnection::class),
			);
		});
		$context->registerService(EnsureImportTables::class, function ($c): EnsureImportTables {
			return new EnsureImportTables(
				$c->get(\OCP\IDBConnection::class),
			);
		});
		$context->registerService(UninstallAgentTables::class, function ($c): UninstallAgentTables {
			return new UninstallAgentTables(
				$c->get(\OCP\IDBConnection::class),
			);
		});

		// _shared/agent-auth pack — scoped AI-agent tokens (SPEC.md FM-16,
		// suite MCP contract). The middleware verifies the token, seat, scope,
		// confirm gate and mutation budget before a tool route runs.
		$context->registerService(\OCA\MemoCheck\Agent\AgentManifest::class, function ($c) {
			return new \OCA\MemoCheck\Agent\AgentManifest(
				'memocheck',
				\dirname(__DIR__, 2) . '/appinfo/agent-manifest.json',
			);
		});
		$context->registerService(\OCA\MemoCheck\Agent\AgentSeatGate::class, function ($c) {
			return new \OCA\MemoCheck\Agent\MemoCheckAgentSeatGate(
				$c->get(\OCA\MemoCheck\Service\LicenseService::class),
			);
		});
		$context->registerService(\OCA\MemoCheck\Agent\AgentAccessGate::class, function ($c) {
			return new \OCA\MemoCheck\Agent\MemoCheckAgentAccessGate(
				$c->get(AccessControlService::class),
				$c->get(\OCP\IGroupManager::class),
			);
		});
		$context->registerService(\OCA\MemoCheck\Middleware\AgentAuthMiddleware::class, function ($c) {
			return new \OCA\MemoCheck\Middleware\AgentAuthMiddleware(
				$c->get(\OCP\IRequest::class),
				$c->get(\OCA\MemoCheck\Agent\AgentContext::class),
				$c->get(\OCA\MemoCheck\Agent\AgentTokenService::class),
				$c->get(\OCA\MemoCheck\Agent\AgentManifest::class),
				$c->get(\OCA\MemoCheck\Agent\AgentSeatGate::class),
				$c->get(\OCA\MemoCheck\Agent\AgentAuditMapper::class),
				$c->get(\Psr\Log\LoggerInterface::class),
				'memocheck',
				$c->get(\OCA\MemoCheck\Agent\AgentWebhookDispatcher::class),
				$c->get(\OCA\MemoCheck\Agent\AgentAccessGate::class),
				$c->get(\OCP\L10N\IFactory::class),
			);
		});
		$context->registerMiddleware(\OCA\MemoCheck\Middleware\AgentAuthMiddleware::class);

		// FM-08/09 companion API gate (SPEC §5.15): app-password auth +
		// access-door + license/seat for /api/mobile/v1/* — bootstrap and
		// capabilities stay seat-exempt so the app can render licensing state.
		$context->registerMiddleware(\OCA\MemoCheck\Middleware\CompanionAuthMiddleware::class);

		$context->registerEventListener(
			\OCP\User\Events\UserDeletedEvent::class,
			\OCA\MemoCheck\Listener\AgentUserDeletedListener::class,
		);

	}

	public function boot(IBootContext $context): void {
		$app = $context->getAppContainer();
		// Access door on the app menu entry (FM-13): hidden for users the
		// door excludes, so restricted mode never advertises a dead door.
		NavGate::register(
			$app,
			'memocheck.page.index',
			'app.svg',
			'MemoCheck',
			12,
			static fn(string $uid): bool => $app->get(AccessControlService::class)->canUseApp($uid),
		);
		// FM-12: register the .mmpage Files open action. The 'files'
		// dependency scopes the script to Files-app page loads only.
		$user = $app->get(\OCP\IUserSession::class)->getUser();
		if ($user !== null && $app->get(AccessControlService::class)->canUseApp($user->getUID())) {
			\OCP\Util::addScript(self::APP_ID, 'files-action', 'files');
		}
	}
}
