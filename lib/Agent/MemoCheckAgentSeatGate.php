<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Agent;

use OCA\MemoCheck\Service\LicenseService;

/**
 * Per-request seat entitlement for agent requests (SPEC.md FM-16). Delegates
 * to the app's mobile-seat authority — a revoked seat kills the token on its
 * next call, without waiting for token expiry. Any entitlement failure
 * collapses to one uniform 403 — no seat/license existence oracle.
 */
final class MemoCheckAgentSeatGate implements AgentSeatGate
{
	public function __construct(
		private readonly LicenseService $license,
	) {
	}

	public function assertEntitled(string $uid): void
	{
		try {
			if ($this->license->seatGateError($uid) === '') {
				return;
			}
		} catch (AgentException $e) {
			throw $e;
		} catch (\Throwable) {
		}
		throw new AgentException(
			'agent_seat_revoked',
			'This agent token has no active entitlement.',
			403,
		);
	}
}
