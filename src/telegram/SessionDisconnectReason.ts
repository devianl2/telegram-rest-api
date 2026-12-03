import { TelegramUtils } from "./TelegramUtils";

const CONNECTION_LOST_MESSAGES = [
	/^Cannot send requests while disconnected\. You need to call \.connect\(\)$/,
	/^Cannot send requests while disconnected\. Please reconnect\.$/,
	/^Cannot send \S+: sender for dc \d+ is disconnected$/,
	/^Connection to dc \d+ was lost$/,
	/^Could not reconnect to dc \d+$/,
];
const CONNECT_TIMEOUT_MESSAGE = /^Connection to .+ timed out after [\d.]+s$/;
const SYSTEM_ERROR_CODE = /^E[A-Z0-9_]+$/;

export class SessionDisconnectReason {
	static readonly LOGOUT = "logout";
	static readonly AUTHORIZATION_CHECK_FAILED = "authorization_check_failed";
	static readonly NO_RESPONSE = "no_response";
	static readonly UNREACHABLE = "unreachable";
	static readonly CONNECTION_LOST = "connection_lost";
	static readonly CONNECT_TIMEOUT = "connect_timeout";
	static readonly RECEIVING_UPDATES_STALLED = "receiving_updates_stalled";
	static readonly RECONNECTING = "reconnecting";
	static readonly RECONNECT_FAILED = "reconnect_failed";
	static readonly RECONNECTED = "reconnected";

	static fromError(error: unknown, connected: boolean): string {
		const telegramErrorCode = TelegramUtils.telegramErrorCode(error);
		if (telegramErrorCode) return telegramErrorCode;

		if (TelegramUtils.isCredentialError(error)) {
			return SessionDisconnectReason.AUTHORIZATION_CHECK_FAILED;
		}

		if (error instanceof Error) {
			const systemErrorCode = (error as Error & { code?: unknown }).code;
			if (typeof systemErrorCode === "string" && SYSTEM_ERROR_CODE.test(systemErrorCode)) {
				return systemErrorCode;
			}
			if (CONNECTION_LOST_MESSAGES.some((pattern) => pattern.test(error.message))) {
				return SessionDisconnectReason.CONNECTION_LOST;
			}
			if (CONNECT_TIMEOUT_MESSAGE.test(error.message)) {
				return SessionDisconnectReason.CONNECT_TIMEOUT;
			}
		}

		return connected
			? SessionDisconnectReason.NO_RESPONSE
			: SessionDisconnectReason.UNREACHABLE;
	}
}

export class SessionEndTrigger {
	static readonly PROBE = "probe";
	static readonly STALLED = "stalled";
	static readonly RECONNECT = "reconnect";
	static readonly LOGOUT = "logout";

	static invoke(requestName: string): string {
		return `invoke:${requestName}`;
	}
}
