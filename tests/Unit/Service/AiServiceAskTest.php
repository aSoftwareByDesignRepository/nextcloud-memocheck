<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Service;

use OCA\MemoCheck\Db\AiJobMapper;
use OCA\MemoCheck\Exception\AiGateException;
use OCA\MemoCheck\Service\AccessControlService;
use OCA\MemoCheck\Service\AiService;
use OCA\MemoCheck\Service\AskContextService;
use OCA\MemoCheck\Service\LicenseService;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\SettingsService;
use OCP\IConfig;
use OCP\TaskProcessing\IManager;
use PHPUnit\Framework\TestCase;

/**
 * DD-01 ordering rule (spec §DD-01, S-01): the 7-rung gauntlet runs
 * BEFORE context assembly — a denied ask burns zero index queries and
 * zero content fetches.
 */
final class AiServiceAskTest extends TestCase
{
	public function testAskGateBeforeContextAssembly(): void
	{
		$config = $this->createMock(IConfig::class);
		$config->method('getAppValue')->willReturn('');
		$access = $this->createMock(AccessControlService::class);
		$access->method('canUseApp')->willReturn(true);

		$askContext = $this->createMock(AskContextService::class);
		$askContext->expects(self::never())->method('assemble');

		$svc = new AiService(
			$this->createMock(SettingsService::class),
			$this->createMock(LicenseService::class),
			$access,
			$this->createMock(AiJobMapper::class),
			$this->createMock(NotebookService::class),
			$this->createMock(IManager::class),
			$config,
			$askContext,
		);

		try {
			$svc->ask('u1', 'what did we decide about the budget?');
			self::fail('expected AiGateException for master-off ask');
		} catch (AiGateException $e) {
			self::assertSame('ai_disabled', $e->errorCode);
		}
	}
}
