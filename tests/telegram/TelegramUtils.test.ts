import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import bigInt from "big-integer";
import { Api, errors, TelegramClient } from "teleproto";
import { TelegramUtils } from "../../src/telegram/TelegramUtils";

function makeClient(): TelegramClient {
	return {
		uploadFile: vi.fn().mockResolvedValue(
			new Api.InputFile({
				id: BigInt(1) as never,
				parts: 1,
				name: "upload",
				md5Checksum: "",
			}),
		),
	} as unknown as TelegramClient;
}

describe("TelegramUtils.uploadMedia", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({
				ok: true,
				arrayBuffer: async () => new ArrayBuffer(8),
				headers: new Headers({ "content-type": "audio/ogg" }),
			}),
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("marks voice media with DocumentAttributeAudio(voice) and audio/ogg", async () => {
		const media = await TelegramUtils.uploadMedia(
			makeClient(),
			"https://s3.test/chat/456/abc.oga",
			"voice",
		);

		expect(media).toBeInstanceOf(Api.InputMediaUploadedDocument);
		const doc = media as Api.InputMediaUploadedDocument;
		expect(doc.mimeType).toBe("audio/ogg");
		expect(doc.attributes).toHaveLength(1);
		const attr = doc.attributes[0] as Api.DocumentAttributeAudio;
		expect(attr).toBeInstanceOf(Api.DocumentAttributeAudio);
		expect(attr.voice).toBe(true);
	});

	it("keeps plain files as documents with a filename attribute", async () => {
		const media = await TelegramUtils.uploadMedia(
			makeClient(),
			"https://s3.test/chat/456/doc.pdf",
			"file",
		);

		expect(media).toBeInstanceOf(Api.InputMediaUploadedDocument);
		const doc = media as Api.InputMediaUploadedDocument;
		expect(doc.attributes).toHaveLength(1);
		expect(doc.attributes[0]).toBeInstanceOf(Api.DocumentAttributeFilename);
		expect(
			(doc.attributes[0] as Api.DocumentAttributeFilename).fileName,
		).toBe("doc.pdf");
	});
});

describe("TelegramUtils.buildEntities", () => {
	it("maps a blockquote entry to MessageEntityBlockquote", async () => {
		const entities = await TelegramUtils.buildEntities([
			{ type: "blockquote", offset: 3, length: 5 },
		]);

		expect(entities).toHaveLength(1);
		const blockquote = entities![0] as Api.MessageEntityBlockquote;
		expect(blockquote).toBeInstanceOf(Api.MessageEntityBlockquote);
		expect(blockquote.offset).toBe(3);
		expect(blockquote.length).toBe(5);
	});
});

describe("TelegramUtils.pickPhotoSize", () => {
	const real = (type: string, w: number, h: number) =>
		new Api.PhotoSize({ type, w, h, size: w * h });
	// Stripped format: 0x01 marker, then the two header bytes the JPEG template needs.
	const stripped = () =>
		new Api.PhotoStrippedSize({ type: "i", bytes: Buffer.from([1, 40, 37, 0xaa, 0xbb]) });
	const photo = (sizes: Api.TypePhotoSize[]) =>
		new Api.Photo({
			id: bigInt(1),
			accessHash: bigInt(2),
			fileReference: Buffer.from([3]),
			date: 0,
			sizes,
			dcId: 5,
		});

	it("skips the stripped thumbnail Telegram lists last on small photos", () => {
		expect(TelegramUtils.pickPhotoSize(photo([real("m", 85, 79), stripped()]))).toEqual({
			kind: "remote",
			type: "m",
		});
	});

	it("takes the largest real size on large photos", () => {
		const sizes = [stripped(), real("s", 90, 90), real("m", 320, 320), real("x", 800, 800), real("y", 1280, 1280)];
		expect(TelegramUtils.pickPhotoSize(photo(sizes))).toEqual({ kind: "remote", type: "y" });
	});

	it("counts progressive sizes as real", () => {
		const progressive = new Api.PhotoSizeProgressive({ type: "y", w: 1280, h: 960, sizes: [1000, 5000] });
		expect(TelegramUtils.pickPhotoSize(photo([progressive, stripped()]))).toEqual({
			kind: "remote",
			type: "y",
		});
	});

	it("picks by area, not list position", () => {
		const progressive = new Api.PhotoSizeProgressive({ type: "y", w: 1280, h: 960, sizes: [1000, 5000] });
		const sizes = [real("x", 800, 600), stripped(), progressive, real("m", 320, 240)];
		expect(TelegramUtils.pickPhotoSize(photo(sizes))).toEqual({ kind: "remote", type: "y" });
	});

	it("breaks an area tie toward the later element", () => {
		const sizes = [real("a", 400, 300), real("b", 300, 400), real("s", 90, 90)];
		expect(TelegramUtils.pickPhotoSize(photo(sizes))).toEqual({ kind: "remote", type: "b" });
	});

	it("decodes a stripped-only photo into a JPEG", () => {
		const pick = TelegramUtils.pickPhotoSize(photo([stripped()]));

		expect(pick?.kind).toBe("inline");
		const jpeg = (pick as { jpeg: Buffer }).jpeg;
		expect([...jpeg.subarray(0, 2)]).toEqual([0xff, 0xd8]);
	});

	it("returns a cached size's bytes as they are", () => {
		const bytes = Buffer.from([0xff, 0xd8, 0x01, 0x02]);
		const cached = new Api.PhotoCachedSize({ type: "c", w: 50, h: 50, bytes });

		expect(TelegramUtils.pickPhotoSize(photo([cached, stripped()]))).toEqual({
			kind: "inline",
			type: "c",
			jpeg: bytes,
		});
	});
});

describe("TelegramUtils.hashSession", () => {
	it("returns the sha256 hex digest of the session string", () => {
		const sessionId = "some-session-string";

		expect(TelegramUtils.hashSession(sessionId)).toBe(
			createHash("sha256").update(sessionId, "utf8").digest("hex"),
		);
	});
});

describe("TelegramUtils.loggableErrorMessage", () => {
	it("returns the message of the cause when the error has one, so a database error never shows its parameters", () => {
		const error = new Error("Failed query: ... params: secret-session-string", {
			cause: new Error("connect ECONNREFUSED 10.0.0.1:5432"),
		});

		expect(TelegramUtils.loggableErrorMessage(error)).toBe("connect ECONNREFUSED 10.0.0.1:5432");
	});

	it("returns the own message of an error without a cause, such as a Telegram error", () => {
		const error = Object.assign(new Error("RPCError 401: SESSION_REVOKED"), { errorMessage: "SESSION_REVOKED" });

		expect(TelegramUtils.loggableErrorMessage(error)).toBe("RPCError 401: SESSION_REVOKED");
	});

	it.each([undefined, null, "text", 42, { message: "not an Error" }])(
		"returns a fixed text for %j that is not an Error",
		(input) => {
			expect(TelegramUtils.loggableErrorMessage(input)).toBe("unknown error");
		},
	);
});

describe("TelegramUtils.telegramErrorCode", () => {
	it("returns the Telegram code of an error that carries one", () => {
		const error = Object.assign(new Error("RPCError 401: SESSION_REVOKED"), {
			errorMessage: "SESSION_REVOKED",
		});

		expect(TelegramUtils.telegramErrorCode(error)).toBe("SESSION_REVOKED");
	});

	it("accepts digits and underscores after the first capital letter", () => {
		const error = Object.assign(new Error("flood"), { errorMessage: "FLOOD_WAIT_200" });

		expect(TelegramUtils.telegramErrorCode(error)).toBe("FLOOD_WAIT_200");
	});

	it.each(["session_revoked", "Session revoked", "1_STARTS_WITH_DIGIT", "", "WITH SPACE"])(
		"returns null for the errorMessage %j that is not a Telegram code",
		(errorMessage) => {
			expect(TelegramUtils.telegramErrorCode(Object.assign(new Error("x"), { errorMessage }))).toBeNull();
		},
	);

	it("returns null for an errorMessage that is not a string", () => {
		expect(TelegramUtils.telegramErrorCode(Object.assign(new Error("x"), { errorMessage: 401 }))).toBeNull();
	});

	it("returns null for an error with no errorMessage", () => {
		expect(TelegramUtils.telegramErrorCode(new Error("plain"))).toBeNull();
	});

	it.each([undefined, null, "SESSION_REVOKED", 42, { errorMessage: "SESSION_REVOKED" }])(
		"returns null for the input %j that is not an Error",
		(input) => {
			expect(TelegramUtils.telegramErrorCode(input)).toBeNull();
		},
	);
});

describe("TelegramUtils.classifySessionError", () => {
	function telegramError(errorMessage: string, code: number): Error {
		return Object.assign(new Error(`RPCError ${code}: ${errorMessage}`), { errorMessage, code });
	}

	it.each([
		["SESSION_REVOKED", 401],
		["AUTH_KEY_UNREGISTERED", 401],
		["USER_DEACTIVATED_BAN", 401],
		["AUTH_KEY_DUPLICATED", 406],
	])("classifies %s (status %i) as logged_out", (errorMessage, code) => {
		expect(TelegramUtils.classifySessionError(telegramError(errorMessage, code))).toBe("logged_out");
	});

	it("classifies a 401 that carries no Telegram code as logged_out", () => {
		expect(TelegramUtils.classifySessionError(Object.assign(new Error("Unauthorized"), { code: 401 }))).toBe(
			"logged_out",
		);
	});

	it("classifies FROZEN_METHOD_INVALID as frozen", () => {
		expect(TelegramUtils.classifySessionError(telegramError("FROZEN_METHOD_INVALID", 420))).toBe("frozen");
	});

	it.each([
		["PEER_ID_INVALID", 400],
		["CHAT_WRITE_FORBIDDEN", 403],
		["FLOOD_WAIT_200", 420],
		["RPC_CALL_FAIL", 500],
	])("classifies %s (status %i) as neither", (errorMessage, code) => {
		expect(TelegramUtils.classifySessionError(telegramError(errorMessage, code))).toBeNull();
	});

	it.each([new Error("plain"), "SESSION_REVOKED", undefined, null, { code: 401 }])(
		"returns null for %j that is not a Telegram error",
		(input) => {
			expect(TelegramUtils.classifySessionError(input)).toBeNull();
		},
	);
});

describe("TelegramUtils.floodWaitSeconds", () => {
	it("returns the seconds of a FloodWaitError", () => {
		const error = new errors.FloodWaitError({ request: new Api.updates.GetState(), capture: 200 });

		expect(TelegramUtils.floodWaitSeconds(error)).toBe(200);
	});

	it("returns null for a 420 error that is not a FloodWaitError", () => {
		const error = Object.assign(new Error("RPCError 420: FLOOD_WAIT_200"), {
			errorMessage: "FLOOD_WAIT_200",
			code: 420,
		});

		expect(TelegramUtils.floodWaitSeconds(error)).toBeNull();
	});

	it("returns null for a plain Error", () => {
		expect(TelegramUtils.floodWaitSeconds(new Error("plain"))).toBeNull();
	});

	it.each([undefined, null, "FLOOD_WAIT_200", 200, { seconds: 200 }])(
		"returns null for %j that is not an Error",
		(input) => {
			expect(TelegramUtils.floodWaitSeconds(input)).toBeNull();
		},
	);
});
