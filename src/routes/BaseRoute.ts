import { FastifyInstance } from "fastify";
import { TelegramClientService } from "../telegram/TelegramClientService";
import { TelegramUtils } from "../telegram/TelegramUtils";

export abstract class BaseRoute {
	abstract register(fastify: FastifyInstance): Promise<void>;
	/**
	 * Resolves a Telegram client for the given session and executes the
	 * operation. Temporary (non-pooled) clients are destroyed after use.
	 * A session the watchdog is reconnecting is answered with 503 and gets no
	 * client of its own.
	 * A session Telegram rejects is not ended here: the error is reported to
	 * the watchdog, which ends the session at once and keeps its row.
	 * Caution: Use this method for authorized sessions only (E.g send message, get user info, logout, etc.).
	 */
	protected async withTelegramSession<T>(
		sessionId: string,
		operation: (client: TelegramClientService) => Promise<T>,
	): Promise<T> {
		if (TelegramClientService.isReconnecting(sessionId)) {
			throw Object.assign(new Error("Session is reconnecting. Please try again."), {
				code: 503,
			});
		}
		if (!TelegramClientService.isPooled(sessionId)) {
			const sessionRecord = await TelegramClientService.findSessionRecord(sessionId).catch(
				(error: unknown) => {
					console.error(
						`[BaseRoute] Session lookup failed: ${error instanceof Error && error.cause instanceof Error ? error.cause.message : "database error"}`,
					);
					throw Object.assign(new Error("Session lookup failed. Please try again."), {
						code: 503,
					});
				},
			);
			if (!sessionRecord) {
				console.warn(
					`[BaseRoute] Session not found session=${TelegramUtils.hashSession(sessionId).slice(0, 12)}`,
				);
				throw Object.assign(
					new Error("Session not found on this server. Please reconnect the channel."),
					{ code: 401 },
				);
			}
		}
		const isPooled = TelegramClientService.isPooled(sessionId);
		const client = await TelegramClientService.initialize(sessionId);
		try {
			return await operation(client);
		} finally {
			if (!isPooled) await client.destroy();
		}
	}
}
