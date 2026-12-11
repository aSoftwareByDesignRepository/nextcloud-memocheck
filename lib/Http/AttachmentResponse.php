<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Http;

use OCP\AppFramework\Http;
use OCP\AppFramework\Http\ICallbackResponse;
use OCP\AppFramework\Http\IOutput;
use OCP\AppFramework\Http\Response;

/**
 * Streams a page attachment with an authoritative Content-Length.
 *
 * FileDisplayResponse derives Content-Length from the filecache size
 * ($file->getSize()), but app-uploaded attachments are stream-written and
 * carry a stale 0 there — browsers then discard the body entirely
 * (Content-Length: 0) and every real photo fails to render. The caller
 * passes the size fstat()ed from the opened stream, which is always true
 * regardless of cache state (existing attachments heal immediately).
 */
final class AttachmentResponse extends Response implements ICallbackResponse {
	/** @var resource|null */
	private mixed $stream;

	/**
	 * @param resource $stream opened binary stream (closed by callback())
	 * @param int $size actual byte size of the stream
	 */
	public function __construct($stream, int $size, string $mime, string $name, ?string $etag = null) {
		$this->stream = $stream;
		$safeName = basename(str_replace("\0", '', $name));
		$safeName = str_replace(['"', "\r", "\n"], '', $safeName);
		$headers = [
			'Content-Type' => $mime !== '' ? $mime : 'application/octet-stream',
			'Content-Length' => (string)max(0, $size),
			'Content-Disposition' => 'inline; filename="' . $safeName . '"',
			'Cache-Control' => 'private, max-age=0, no-store',
			'X-Content-Type-Options' => 'nosniff',
		];
		if ($etag !== null && $etag !== '') {
			$headers['ETag'] = '"' . trim($etag, '"') . '"';
		}
		parent::__construct(Http::STATUS_OK, $headers);
	}

	public function callback(IOutput $output): void {
		if (!is_resource($this->stream)) {
			$output->setHttpResponseCode(Http::STATUS_NOT_FOUND);
			return;
		}
		$output->setReadfile($this->stream);
		fclose($this->stream);
		$this->stream = null;
	}
}
