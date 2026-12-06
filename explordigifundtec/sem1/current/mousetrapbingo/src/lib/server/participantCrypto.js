import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
	scryptSync,
	timingSafeEqual
} from 'node:crypto';
import { normalizeTextToken } from '../db/participantValidation.js';

const DEFAULT_DEV_SECRET = 'mousetrapbingo-backend-crypto-secret-key-v1-unr-ads';
const CIPHER_ALGORITHM = 'aes-256-gcm';
const SCRYPT_KEYLEN = 32;

function getBackendSecret() {
	if (typeof process !== 'undefined' && process.env?.BINGO_CRYPTO_SECRET) {
		return process.env.BINGO_CRYPTO_SECRET;
	}
	return DEFAULT_DEV_SECRET;
}

function getMasterKey() {
	const secret = getBackendSecret();
	return scryptSync(secret, 'mousetrapbingo-master-salt-v1', 32);
}

/**
 * Criptografa um valor textual no backend utilizando AES-256-GCM autenticado.
 *
 * @param {string} plainText
 * @returns {{ alg: string, iv: string, tag: string, ciphertext: string }}
 */
export function encryptBackendValue(plainText) {
	const key = getMasterKey();
	const iv = randomBytes(12);
	const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv);
	const encrypted = Buffer.concat([
		cipher.update(String(plainText ?? ''), 'utf8'),
		cipher.final()
	]);
	const tag = cipher.getAuthTag();

	return {
		alg: CIPHER_ALGORITHM,
		iv: iv.toString('hex'),
		tag: tag.toString('hex'),
		ciphertext: encrypted.toString('hex')
	};
}

/**
 * Descriptografa um envelope AES-256-GCM gerado por `encryptBackendValue`.
 *
 * @param {{ alg?: string, iv: string, tag: string, ciphertext: string }} envelope
 * @returns {string}
 */
export function decryptBackendValue(envelope) {
	if (!envelope || typeof envelope !== 'object') {
		throw new TypeError('Envelope criptográfico inválido.');
	}
	const key = getMasterKey();
	const iv = Buffer.from(envelope.iv, 'hex');
	const tag = Buffer.from(envelope.tag, 'hex');
	const encrypted = Buffer.from(envelope.ciphertext, 'hex');

	const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
	decipher.setAuthTag(tag);
	const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
	return decrypted.toString('utf8');
}

/**
 * Gera um hash seguro da senha via `scrypt` com salt aleatório de 16 bytes.
 *
 * @param {string} passwd
 * @param {string} [saltHex]
 * @returns {{ hashHex: string, saltHex: string }}
 */
export function hassPasswd(passwd, saltHex = randomBytes(16).toString('hex')) {
	const clean = String(passwd ?? '').trim();
	const derived = scryptSync(clean, Buffer.from(saltHex, 'hex'), SCRYPT_KEYLEN);
	return {
		hashHex: derived.toString('hex'),
		saltHex
	};
}

/**
 * Verifica uma senha em tempo constante (`timingSafeEqual`) contra o hash armazenado.
 *
 * @param {string} candidatePasswd
 * @param {string} storedHashHex
 * @param {string} saltHex
 * @returns {boolean}
 */
export function verifyPasswd(candidatePasswd, storedHashHex, saltHex) {
	if (!candidatePasswd || !storedHashHex || !saltHex) return false;
	try {
		const { hashHex } = hassPasswd(candidatePasswd, saltHex);
		const a = Buffer.from(hashHex, 'hex');
		const b = Buffer.from(storedHashHex, 'hex');
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	} catch {
		return false;
	}
}

/**
 * Gera um HMAC-SHA256 determinístico para indexação/identificação do nome normalizado.
 *
 * @param {string} participantName
 * @returns {string}
 */
export function computeParticipantNameHmac(participantName) {
	const normalized = normalizeTextToken(participantName).replace(/\s+/g, ' ');
	return createHmac('sha256', getMasterKey()).update(normalized).digest('hex');
}

/**
 * Deriva um `playerId` determinístico e seguro para documentos em `results/{playerId}` e `scores/{playerId}`.
 *
 * @param {object} params
 * @param {string} params.participantName
 * @param {'team' | 'individual'} [params.participantType='individual']
 * @param {string | null} [params.teamId=null]
 * @returns {string}
 */
export function deriveParticipantId({
	participantName,
	participantType = 'individual',
	teamId = null
}) {
	if (participantType === 'team' && teamId) {
		return teamId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
	}
	const slug = normalizeTextToken(participantName)
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, 24);
	const hmacShort = computeParticipantNameHmac(participantName).slice(0, 8);
	return `part_${slug || 'user'}_${hmacShort}`;
}

/**
 * Cria o pacote de credenciais criptografadas de participante (nome e senha criptografados
 * com AES-256-GCM + hash scrypt + HMAC) para armazenamento seguro no documento do jogador.
 *
 * @param {object} params
 * @param {string} params.participantName
 * @param {string} params.passwd
 * @param {'team' | 'individual'} [params.participantType='individual']
 * @param {string | null} [params.teamId=null]
 */
export function createEncryptedParticipantCredentials({
	participantName,
	passwd,
	participantType = 'individual',
	teamId = null
}) {
	const cleanName = String(participantName ?? '').trim();
	const cleanPasswd = String(passwd ?? '').trim();
	const { hashHex, saltHex } = hassPasswd(cleanPasswd);

	return {
		version: 1,
		participantType,
		teamId: teamId ?? null,
		nameHmac: computeParticipantNameHmac(cleanName),
		encryptedName: encryptBackendValue(cleanName),
		encryptedPasswd: encryptBackendValue(cleanPasswd),
		passwdHash: hashHex,
		passwdSalt: saltHex,
		createdAtIso: new Date().toISOString()
	};
}

/**
 * Valida a senha informada pelo usuário contra o pacote `credentials` armazenado.
 *
 * @param {string} passwd
 * @param {object | null | undefined} credentials
 * @returns {boolean}
 */
export function verifyEncryptedParticipantCredentials(passwd, credentials) {
	if (!credentials || typeof credentials !== 'object') return false;
	return verifyPasswd(passwd, credentials.passwdHash, credentials.passwdSalt);
}

/**
 * Emite um token de sessão assinado via HMAC-SHA256 para autenticar operações
 * de montagem, marcação e consulta da cartela pelo participante conectado.
 *
 * @param {object} payload
 * @param {string} payload.sessionId
 * @param {string} payload.playerId
 * @param {string} payload.participantName
 * @param {'team' | 'individual'} payload.participantType
 * @returns {string}
 */
export function issueParticipantAuthToken({
	sessionId,
	playerId,
	participantName,
	participantType
}) {
	const data = {
		sessionId,
		playerId,
		participantName,
		participantType,
		iat: Date.now()
	};
	const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
	const signature = createHmac('sha256', getMasterKey()).update(encoded).digest('base64url');
	return `${encoded}.${signature}`;
}

/**
 * Verifica a assinatura de um token emitido por `issueParticipantAuthToken` e retorna seu payload.
 *
 * @param {string} token
 * @returns {{ valid: boolean, payload: object | null }}
 */
export function verifyParticipantAuthToken(token) {
	if (!token || typeof token !== 'string' || !token.includes('.')) {
		return { valid: false, payload: null };
	}

	const [encoded, signature] = token.split('.');
	if (!encoded || !signature) {
		return { valid: false, payload: null };
	}

	try {
		const expectedSig = createHmac('sha256', getMasterKey()).update(encoded).digest('base64url');
		const sigBuf = Buffer.from(signature, 'utf8');
		const expBuf = Buffer.from(expectedSig, 'utf8');
		if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
			return { valid: false, payload: null };
		}

		const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
		return { valid: true, payload };
	} catch {
		return { valid: false, payload: null };
	}
}

/**
 * Deriva um `adminId` determinístico e seguro para documentos de administrador/operador.
 *
 * @param {object} params
 * @param {string} params.adminName
 * @returns {string}
 */
export function deriveAdminId({ adminName }) {
	const slug = normalizeTextToken(adminName)
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, 24);
	const hmacShort = computeParticipantNameHmac(`admin:${adminName}`).slice(0, 8);
	return `adm_${slug || 'operador'}_${hmacShort}`;
}

/**
 * Cria o pacote de credenciais criptografadas de administrador/operador (nome e senha
 * criptografados com AES-256-GCM + hash scrypt + HMAC) seguindo o mesmo padrão dos participantes.
 *
 * @param {object} params
 * @param {string} params.adminName
 * @param {string} params.passwd
 */
export function createEncryptedAdminCredentials({ adminName, passwd }) {
	const cleanName = String(adminName ?? '').trim();
	const cleanPasswd = String(passwd ?? '').trim();
	const { hashHex, saltHex } = hassPasswd(cleanPasswd);

	return {
		version: 1,
		role: 'admin',
		nameHmac: computeParticipantNameHmac(`admin:${cleanName}`),
		encryptedName: encryptBackendValue(cleanName),
		encryptedPasswd: encryptBackendValue(cleanPasswd),
		passwdHash: hashHex,
		passwdSalt: saltHex,
		createdAtIso: new Date().toISOString()
	};
}

/**
 * Valida a senha informada pelo administrador/operador contra o pacote `credentials` armazenado.
 *
 * @param {string} passwd
 * @param {object | null | undefined} credentials
 * @returns {boolean}
 */
export function verifyEncryptedAdminCredentials(passwd, credentials) {
	if (!credentials || typeof credentials !== 'object') return false;
	if (credentials.role && credentials.role !== 'admin') return false;
	return verifyPasswd(passwd, credentials.passwdHash, credentials.passwdSalt);
}

/**
 * Emite um token de sessão assinado via HMAC-SHA256 com separação de domínio (`admin.`)
 * para autenticar operações administrativas do torneio.
 *
 * @param {object} payload
 * @param {string} payload.adminId
 * @param {string} payload.adminName
 * @returns {string}
 */
export function issueAdminAuthToken({ adminId, adminName }) {
	const data = {
		role: 'admin',
		adminId,
		adminName,
		iat: Date.now()
	};
	const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
	const signature = createHmac('sha256', getMasterKey())
		.update(`admin.${encoded}`)
		.digest('base64url');
	return `${encoded}.${signature}`;
}

/**
 * Verifica a assinatura e o escopo (`role === 'admin'`) de um token emitido por `issueAdminAuthToken`.
 *
 * @param {string} token
 * @returns {{ valid: boolean, payload: object | null }}
 */
export function verifyAdminAuthToken(token) {
	if (!token || typeof token !== 'string' || !token.includes('.')) {
		return { valid: false, payload: null };
	}

	const [encoded, signature] = token.split('.');
	if (!encoded || !signature) {
		return { valid: false, payload: null };
	}

	try {
		const expectedSig = createHmac('sha256', getMasterKey())
			.update(`admin.${encoded}`)
			.digest('base64url');
		const sigBuf = Buffer.from(signature, 'utf8');
		const expBuf = Buffer.from(expectedSig, 'utf8');
		if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
			return { valid: false, payload: null };
		}

		const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
		if (payload?.role !== 'admin' || !payload?.adminId) {
			return { valid: false, payload: null };
		}
		return { valid: true, payload };
	} catch {
		return { valid: false, payload: null };
	}
}
