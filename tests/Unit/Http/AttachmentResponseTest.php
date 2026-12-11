<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Http;

use OCA\MemoCheck\Http\AttachmentResponse;
use OCP\AppFramework\Http\IOutput;
use PHPUnit\Framework\TestCase;

/**
 * AttachmentResponse pins Content-Length from the caller-supplied real
 * size (fstat) — never from the filecache. Regression guard for the
 * "uploaded images render as a red filename" bug: FileDisplayResponse
 * used the stale-0 cache size and browsers discarded the whole body.
 */
final class AttachmentResponseTest extends TestCase {
	private function stream(string $bytes) {
		$stream = fopen('php://temp', 'r+b');
		self::assertIsResource($stream);
		fwrite($stream, $bytes);
		rewind($stream);
		return $stream;
	}

	public function testHeadersCarryRealContentLengthAndSafeDisposition(): void {
		$bytes = str_repeat("jpeg-bytes\xFF\xD8", 4000);
		$resp = new AttachmentResponse($this->stream($bytes), strlen($bytes), 'image/jpeg', 'photo.jpg', 'abc123');
		$headers = $resp->getHeaders();
		self::assertSame((string)strlen($bytes), $headers['Content-Length']);
		self::assertSame('image/jpeg', $headers['Content-Type']);
		self::assertSame('inline; filename="photo.jpg"', $headers['Content-Disposition']);
		self::assertSame('nosniff', $headers['X-Content-Type-Options']);
		self::assertSame('"abc123"', $headers['ETag']);
	}

	public function testCallbackHandsExactBytesToOutput(): void {
		$bytes = random_bytes(5000);
		$resp = new AttachmentResponse($this->stream($bytes), strlen($bytes), 'image/jpeg', 'x.jpg');
		$output = new class implements IOutput {
			public ?string $sent = null;
			public function setOutput($out) {
				$this->sent = $out;
			}
			public function getHttpResponseCode() {
				return 200;
			}
			public function setHttpResponseCode($code) {
			}
			public function setHeader($header) {
			}
			public function setReadfile($stream) {
				$this->sent = stream_get_contents($stream);
			}
			public function setCookie($name, $value, $expire, $path, $domain, $secure, $httpOnly, $sameSite = 'Lax') {
			}
		};
		$resp->callback($output);
		self::assertSame($bytes, $output->sent);
	}

	public function testFilenameIsSanitized(): void {
		$resp = new AttachmentResponse($this->stream('x'), 1, 'image/png', "../evil\"\r\n.png");
		self::assertSame('inline; filename="evil.png"', $resp->getHeaders()['Content-Disposition']);
	}
}
