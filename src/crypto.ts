/*
 * Cryptography for Enclave.
 *
 * Uses the Web Crypto API (available in Obsidian's Electron runtime and on
 * mobile via Capacitor). Keys are derived from a password with PBKDF2 and
 * content is sealed with AES-GCM (authenticated encryption), so a wrong
 * password / tampered ciphertext fails decryption rather than returning junk.
 */

export const DEFAULT_ITERATIONS = 310000;
/** Accepted bounds for the (untrusted, in-cleartext) iteration count on decrypt. */
export const MIN_ITERATIONS = 100000;
export const MAX_ITERATIONS = 10000000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BITS = 256;

export type EnclaveScope = "vault" | "note";

/** Serializable payload stored inside the locked note. */
export interface EnclavePayload {
	/** Payload format version, for forward compatibility. */
	v: number;
	alg: "AES-GCM";
	kdf: "PBKDF2";
	hash: "SHA-256";
	iterations: number;
	/** base64-encoded random salt */
	salt: string;
	/** base64-encoded random initialization vector */
	iv: string;
	/** base64-encoded ciphertext (includes the GCM auth tag) */
	ct: string;
	/** whether this note expects the vault password or its own password */
	scope: EnclaveScope;
}

/** Thrown when decryption fails (wrong password or corrupted data). */
export class DecryptError extends Error {
	constructor(message = "Incorrect password or the encrypted data is corrupted.") {
		super(message);
		this.name = "DecryptError";
	}
}

/** Thrown when the post-encryption round-trip self-check fails. */
export class SelfCheckError extends Error {
	constructor(
		message = "Encryption self-check failed: the ciphertext did not decrypt back to the original. Aborting to avoid data loss."
	) {
		super(message);
		this.name = "SelfCheckError";
	}
}

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < view.length; i += chunk) {
		binary += String.fromCharCode(...view.subarray(i, i + chunk));
	}
	return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

async function deriveKey(
	password: string,
	salt: Uint8Array,
	iterations: number,
	extractable = false
): Promise<CryptoKey> {
	const baseKey = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(password),
		"PBKDF2",
		false,
		["deriveKey"]
	);
	return crypto.subtle.deriveKey(
		{ name: "PBKDF2", salt, iterations, hash: "SHA-256" },
		baseKey,
		{ name: "AES-GCM", length: KEY_BITS },
		extractable,
		["encrypt", "decrypt"]
	);
}

/** Encrypt plaintext into a self-describing payload. */
export async function encryptContent(
	plaintext: string,
	password: string,
	scope: EnclaveScope,
	iterations: number = DEFAULT_ITERATIONS
): Promise<EnclavePayload> {
	const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const key = await deriveKey(password, salt, iterations);
	const ct = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv },
		key,
		new TextEncoder().encode(plaintext)
	);
	return {
		v: 1,
		alg: "AES-GCM",
		kdf: "PBKDF2",
		hash: "SHA-256",
		iterations,
		salt: toBase64(salt),
		iv: toBase64(iv),
		ct: toBase64(ct),
		scope,
	};
}

/**
 * Encrypt, then immediately decrypt and verify the result equals the original
 * before returning. This guarantees the payload is decryptable with the given
 * password, so a caller can safely overwrite the plaintext on disk. Throws
 * {@link SelfCheckError} if the round-trip does not match.
 */
export async function encryptContentVerified(
	plaintext: string,
	password: string,
	scope: EnclaveScope,
	iterations: number = DEFAULT_ITERATIONS
): Promise<EnclavePayload> {
	const payload = await encryptContent(plaintext, password, scope, iterations);
	const roundTrip = await decryptContent(payload, password);
	if (roundTrip !== plaintext) {
		throw new SelfCheckError();
	}
	return payload;
}

/** Decrypt a payload back to plaintext. Throws {@link DecryptError} on failure. */
export async function decryptContent(
	payload: EnclavePayload,
	password: string
): Promise<string> {
	// Validate the self-described, unauthenticated parameters before doing any
	// expensive key derivation. A corrupted/tampered payload should fail fast and
	// safely rather than e.g. freezing the UI with an absurd iteration count or
	// silently running an algorithm we never produced.
	if (payload.alg !== "AES-GCM" || payload.kdf !== "PBKDF2" || payload.hash !== "SHA-256") {
		throw new DecryptError("Unsupported or unrecognized encryption parameters.");
	}
	if (
		!Number.isInteger(payload.iterations) ||
		payload.iterations < MIN_ITERATIONS ||
		payload.iterations > MAX_ITERATIONS
	) {
		throw new DecryptError("Encryption parameters are out of the accepted range.");
	}

	try {
		const salt = fromBase64(payload.salt);
		const iv = fromBase64(payload.iv);
		const ct = fromBase64(payload.ct);
		if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || ct.length === 0) {
			throw new DecryptError("Encrypted data is malformed.");
		}
		const key = await deriveKey(password, salt, payload.iterations);
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
		return new TextDecoder().decode(plain);
	} catch (e) {
		if (e instanceof DecryptError) throw e;
		throw new DecryptError();
	}
}

/** Fixed text a password check encrypts; decrypting it back proves a password is the right one. */
const CHECK_TEXT = "enclave-password-check";

/**
 * Encrypt a fixed text with `password`, so a password entered later can be
 * checked against it. It's as hard to brute-force as any locked note, so
 * storing it reveals nothing a locked note doesn't.
 */
export function createPasswordCheck(
	password: string,
	scope: EnclaveScope,
	iterations: number = DEFAULT_ITERATIONS
): Promise<EnclavePayload> {
	return encryptContent(CHECK_TEXT, password, scope, iterations);
}

/** Whether `password` is the one `check` was created with. */
export async function passwordMatchesCheck(check: EnclavePayload, password: string): Promise<boolean> {
	try {
		return (await decryptContent(check, password)) === CHECK_TEXT;
	} catch (e) {
		if (e instanceof DecryptError) return false;
		throw e;
	}
}

/**
 * A key prepared while a note's password is known, so the note can be locked
 * again later without it. It produces an ordinary locked note that opens with
 * the password. It opens nothing locked before: it belongs to a fresh salt.
 */
export interface RelockKey {
	iterations: number;
	/** base64-encoded random salt the key was derived with */
	salt: string;
	/** base64-encoded AES key */
	key: string;
	/** base64-encoded SHA-256 over the fields above, see {@link sealWithRelockKey} */
	digest: string;
}

async function relockDigest(iterations: number, salt: string, key: string): Promise<string> {
	return toBase64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${iterations}|${salt}|${key}`)));
}

/** Derive a key from `password` that can lock one note later, without the password. */
export async function createRelockKey(password: string, iterations: number): Promise<RelockKey> {
	const saltBytes = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
	const derived = await deriveKey(password, saltBytes, iterations, true);
	const salt = toBase64(saltBytes);
	const key = toBase64(await crypto.subtle.exportKey("raw", derived));
	return { iterations, salt, key, digest: await relockDigest(iterations, salt, key) };
}

export function isRelockKey(value: unknown): value is RelockKey {
	const k = value as RelockKey | null;
	return (
		typeof k === "object" &&
		k !== null &&
		Number.isInteger(k.iterations) &&
		typeof k.salt === "string" &&
		typeof k.key === "string" &&
		typeof k.digest === "string"
	);
}

/**
 * Encrypt with a prepared key instead of a password. A key damaged in storage
 * would lock the note so that its password no longer opens it, and without the
 * password a round trip can't notice, so the key's digest is checked first.
 * Throws {@link SelfCheckError} rather than return anything doubtful.
 */
export async function sealWithRelockKey(
	plaintext: string,
	relock: RelockKey,
	scope: EnclaveScope
): Promise<EnclavePayload> {
	const { iterations, salt, key: rawKey } = relock;
	if (
		iterations < MIN_ITERATIONS ||
		iterations > MAX_ITERATIONS ||
		(await relockDigest(iterations, salt, rawKey)) !== relock.digest
	) {
		throw new SelfCheckError("The saved key for locking this note again is damaged.");
	}
	const key = await crypto.subtle.importKey("raw", fromBase64(rawKey), { name: "AES-GCM" }, false, [
		"encrypt",
		"decrypt",
	]);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
	const roundTrip = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct));
	if (roundTrip !== plaintext) throw new SelfCheckError();
	return {
		v: 1,
		alg: "AES-GCM",
		kdf: "PBKDF2",
		hash: "SHA-256",
		iterations,
		salt,
		iv: toBase64(iv),
		ct: toBase64(ct),
		scope,
	};
}
