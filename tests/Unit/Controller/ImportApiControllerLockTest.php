<?php
/** OT-03/OT-04 commit-guard hardening — never a bare 500 on a locked marker. */

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Controller;

use OCA\MemoCheck\Controller\ImportApiController;
use OCA\MemoCheck\Service\ConflictException;
use OCA\MemoCheck\Service\ImportService;
use OCP\IL10N;
use OCP\IRequest;
use OCP\IUser;
use OCP\IUserSession;
use OCP\Lock\LockedException;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

/**
 * Live reproduction (2026-12-11): bundle commit hit
 * `".mmbook.json" is locked` after putContentCas exhausted its retry
 * window and the ConflictException escaped as `{"s":500}`. The guard must
 * answer with the app's honest error shape (409 + named reason + retry
 * guidance) — and must NOT swallow unrelated programming errors.
 */
class ImportApiControllerLockTest extends TestCase
{
	private IRequest&MockObject $request;
	private ImportService&MockObject $imports;
	private ImportApiController $controller;

	protected function setUp(): void
	{
		$this->request = $this->createMock(IRequest::class);
		$this->request->method('getParams')->willReturn([
			'batchUuid' => 'b-1',
			'decision' => 'new',
		]);
		$this->imports = $this->getMockBuilder(ImportService::class)
			->disableOriginalConstructor()->getMock();

		$user = $this->createMock(IUser::class);
		$user->method('getUID')->willReturn('mmc_e2e');
		$session = $this->createMock(IUserSession::class);
		$session->method('getUser')->willReturn($user);

		$l = $this->createMock(IL10N::class);
		$l->method('t')->willReturnCallback(static fn (string $text) => $text);
		$this->controller = new ImportApiController('memocheck', $this->request, $this->imports, $session, $l);
	}

	public function testLockedMarkerConflictMapsTo409Locked(): void
	{
		$this->imports->method('commitBundle')
			->willThrowException(new ConflictException('"/mmc_e2e/files/MemoCheck/OneNote Export/.mmbook.json" is locked'));

		$r = $this->controller->commitBundle();
		$this->assertSame(409, $r->getStatus());
		$data = $r->getData();
		$this->assertFalse($data['ok']);
		$this->assertSame('locked', $data['error']);
		$this->assertStringContainsString('try the same import again', $data['message']);
	}

	public function testDirectLockedExceptionMapsTo409Locked(): void
	{
		$this->imports->method('commitBundle')
			->willThrowException(new LockedException('restore in progress'));

		$r = $this->controller->commitBundle();
		$this->assertSame(409, $r->getStatus());
		$this->assertSame('locked', $r->getData()['error']);
	}

	public function testGenericConflictMapsTo409Conflict(): void
	{
		$this->imports->method('commitNotion')
			->willThrowException(new ConflictException());

		$r = $this->controller->commitNotion();
		$this->assertSame(409, $r->getStatus());
		$data = $r->getData();
		$this->assertSame('conflict', $data['error']);
		$this->assertStringContainsString('try the same import again', $data['message']);
	}

	public function testSuccessfulCommitStill201(): void
	{
		$this->imports->method('commitBundle')
			->willReturn(['success' => true, 'batchUuid' => 'b-1']);

		$r = $this->controller->commitBundle();
		$this->assertSame(201, $r->getStatus());
		$this->assertTrue($r->getData()['ok']);
	}

	public function testDryRunLockedMarkerMapsTo409LockedNot500(): void
	{
		// Re-check 2026-12-11: bundle dry-run 500'd live — listNotebooks()
		// reconciles (writes) markers on read, so a locked ".mmbook.json"
		// escaped the read-shaped dry run uncaught. Guard must map it.
		$this->imports->method('dryRunBundle')
			->willThrowException(new ConflictException('"/mmc_e2e/files/MemoCheck/Imported Workspace/.mmbook.json" is locked'));
		$this->request->method('getParam')->willReturn(base64_encode('x'));

		$r = $this->controller->dryRunBundle();
		$this->assertSame(409, $r->getStatus());
		$data = $r->getData();
		$this->assertFalse($data['ok']);
		$this->assertSame('locked', $data['error']);
		$this->assertStringContainsString('try the same import again', $data['message']);
	}

	public function testDryRunGenericConflictMapsTo409Conflict(): void
	{
		$this->imports->method('dryRunNotion')
			->willThrowException(new ConflictException());
		$this->request->method('getParam')->willReturn(base64_encode('x'));

		$r = $this->controller->dryRunNotion();
		$this->assertSame(409, $r->getStatus());
		$this->assertSame('conflict', $r->getData()['error']);
	}

	public function testUnrelatedThrowableStillBubbles(): void
	{
		$this->imports->method('commitBundle')
			->willThrowException(new \RuntimeException('boom'));

		$this->expectException(\RuntimeException::class);
		$this->expectExceptionMessage('boom');
		$this->controller->commitBundle();
	}
}
