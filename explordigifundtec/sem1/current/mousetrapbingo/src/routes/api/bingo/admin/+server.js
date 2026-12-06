import { json } from '@sveltejs/kit';
import {
	ADMIN_MIN_PASSWD_LEN,
	createBingoDatabase,
	validateAdminRegistration
} from '$lib/db/bingoDatabase.js';
import {
	createEncryptedAdminCredentials,
	deriveAdminId,
	issueAdminAuthToken,
	verifyAdminAuthToken,
	verifyEncryptedAdminCredentials
} from '$lib/server/participantCrypto.js';

/**
 * GET /api/bingo/admin
 * Retorna metadados de autenticação de administrador/operador (comprimento mínimo de senha = 12)
 * e valida o `authToken` de sessão administrativa quando `adminId` + `authToken` são informados.
 */
export async function GET({ url }) {
	const adminId = url.searchParams.get('adminId');
	const authToken = url.searchParams.get('authToken');

	const db = createBingoDatabase();
	const operators = await db.listAdminOperators();

	let authenticated = false;
	let verifiedPayload = null;
	if (adminId && authToken) {
		const check = verifyAdminAuthToken(authToken);
		if (check.valid && check.payload?.adminId === adminId) {
			authenticated = true;
			verifiedPayload = check.payload;
		}
	}

	return json({
		ok: true,
		minPasswdLen: ADMIN_MIN_PASSWD_LEN,
		authenticated,
		admin: verifiedPayload,
		operatorsCount: operators.length
	});
}

/**
 * POST /api/bingo/admin
 * Segue o mesmo padrão criptográfico dos participantes (`AES-256-GCM` + `scrypt` + token HMAC),
 * exigindo comprimento mínimo de 12 caracteres para a senha do administrador/operador:
 * - `register`: cadastra (ou reautentica com senha válida) um administrador/operador
 * - `reaccess`: autentica um administrador/operador existente via nome + senha (>= 12 caracteres)
 * - `verify`: valida a assinatura e o escopo de um `authToken` administrativo
 */
export async function POST({ request }) {
	let body;
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Corpo JSON inválido na requisição.' }, { status: 400 });
	}

	const action = body?.action || 'register';
	const db = createBingoDatabase();

	if (action === 'verify') {
		const check = verifyAdminAuthToken(body?.authToken ?? '');
		const matchesId = !body?.adminId || check.payload?.adminId === body.adminId;
		const valid = Boolean(check.valid && matchesId);
		return json(
			{
				ok: valid,
				valid,
				payload: valid ? check.payload : null,
				...(valid
					? {}
					: {
							error: 'Sessão administrativa inválida ou expirada. Autentique-se novamente.'
						})
			},
			{ status: valid ? 200 : 401 }
		);
	}

	const clientAdmins = Array.isArray(body?.existingAdmins) ? body.existingAdmins : [];
	if (db.useLocalFallback && clientAdmins.length > 0) {
		db.hydrateLocalFallbackAdmins(clientAdmins);
	}

	const serverAdmins = await db.listAdminOperators();
	const mergedById = new Map();
	for (const adm of [...serverAdmins, ...clientAdmins]) {
		if (adm?.adminId && !mergedById.has(adm.adminId)) {
			mergedById.set(adm.adminId, adm);
		}
	}
	const mergedAdmins = Array.from(mergedById.values());

	if (action === 'register') {
		const validation = validateAdminRegistration({
			adminName: body?.adminName ?? '',
			passwd: body?.passwd ?? ''
		});

		if (!validation.valid) {
			return json(
				{
					ok: false,
					field: validation.field,
					error: validation.error
				},
				{ status: 422 }
			);
		}

		const resolvedName = validation.resolvedName;
		const finalAdminId = deriveAdminId({ adminName: resolvedName });

		const existingAdmin =
			mergedAdmins.find(
				(adm) =>
					adm?.adminId === finalAdminId ||
					(typeof adm?.adminName === 'string' &&
						adm.adminName.trim().toLowerCase() === resolvedName.toLowerCase())
			) ?? null;

		const credentialsToCheck = body?.storedCredentials ?? existingAdmin?.credentials ?? null;
		if (credentialsToCheck) {
			const passOk = verifyEncryptedAdminCredentials(body?.passwd ?? '', credentialsToCheck);
			if (!passOk) {
				return json(
					{
						ok: false,
						field: 'passwd',
						error: 'Este administrador/operador já está cadastrado e a senha informada não confere.'
					},
					{ status: 403 }
				);
			}
		}

		const credentials = createEncryptedAdminCredentials({
			adminName: resolvedName,
			passwd: body.passwd
		});

		try {
			const operator = await db.upsertAdminOperator({
				adminId: finalAdminId,
				adminName: resolvedName,
				credentials
			});

			const authToken = issueAdminAuthToken({
				adminId: finalAdminId,
				adminName: resolvedName
			});

			return json({
				ok: true,
				adminId: finalAdminId,
				adminName: resolvedName,
				role: 'admin',
				authToken,
				credentials,
				operator
			});
		} catch (err) {
			return json(
				{
					ok: false,
					error: err?.message || 'Erro ao registrar administrador/operador.'
				},
				{ status: 422 }
			);
		}
	}

	if (action === 'reaccess') {
		const cleanName = typeof body?.adminName === 'string' ? body.adminName.trim() : '';
		if (!cleanName) {
			return json(
				{
					ok: false,
					field: 'adminName',
					error: 'Informe o nome do administrador/operador.'
				},
				{ status: 422 }
			);
		}

		const cleanPasswd = typeof body?.passwd === 'string' ? body.passwd.trim() : '';
		if (cleanPasswd.length < ADMIN_MIN_PASSWD_LEN) {
			return json(
				{
					ok: false,
					field: 'passwd',
					error: `A senha do administrador/operador deve conter pelo menos ${ADMIN_MIN_PASSWD_LEN} caracteres.`
				},
				{ status: 422 }
			);
		}

		const targetAdminId = body?.adminId || deriveAdminId({ adminName: cleanName });
		const existingAdmin =
			mergedAdmins.find(
				(adm) =>
					adm?.adminId === targetAdminId ||
					(typeof adm?.adminName === 'string' &&
						adm.adminName.trim().toLowerCase() === cleanName.toLowerCase())
			) ?? null;

		const credentialsToVerify = body?.storedCredentials ?? existingAdmin?.credentials ?? null;
		if (!credentialsToVerify) {
			return json(
				{
					ok: false,
					field: 'adminName',
					error: 'Administrador/operador não encontrado.'
				},
				{ status: 404 }
			);
		}

		const validPasswd = verifyEncryptedAdminCredentials(cleanPasswd, credentialsToVerify);
		if (!validPasswd) {
			return json(
				{
					ok: false,
					field: 'passwd',
					error: 'Senha incorreta para o administrador/operador informado.'
				},
				{ status: 403 }
			);
		}

		const finalId = existingAdmin?.adminId ?? targetAdminId;
		const finalName = existingAdmin?.adminName ?? cleanName;

		const authToken = issueAdminAuthToken({
			adminId: finalId,
			adminName: finalName
		});

		return json({
			ok: true,
			adminId: finalId,
			adminName: finalName,
			role: 'admin',
			authToken,
			credentials: credentialsToVerify
		});
	}

	return json({ ok: false, error: `Ação administrativa desconhecida: '${action}'.` }, { status: 400 });
}
