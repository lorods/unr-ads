import { json } from '@sveltejs/kit';
import {
	ADMIN_ALREADY_REGISTERED_ERR_MSG,
	ADMIN_MIN_PASSWD_LEN,
	MAX_ADMIN_OPERATORS,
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
 * Retorna metadados de autenticação de administrador/operador (comprimento mínimo de senha = 12,
 * limite máximo de operadores = 1) e valida o `authToken` administrativo quando informado.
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
		const matchesSoleOperator =
			operators.length === 0 || operators.some((adm) => adm?.adminId === adminId);
		if (check.valid && check.payload?.adminId === adminId && matchesSoleOperator) {
			authenticated = true;
			verifiedPayload = check.payload;
		}
	}

	return json({
		ok: true,
		minPasswdLen: ADMIN_MIN_PASSWD_LEN,
		maxOperators: MAX_ADMIN_OPERATORS,
		hasRegisteredAdmin: operators.length >= MAX_ADMIN_OPERATORS,
		authenticated,
		admin: verifiedPayload,
		operatorsCount: operators.length
	});
}

/**
 * POST /api/bingo/admin
 * Segue o mesmo padrão criptográfico dos participantes (`AES-256-GCM` + `scrypt` + token HMAC),
 * exigindo comprimento mínimo de 12 caracteres para a senha e permitindo o upsert de APENAS UM
 * usuário administrador/operador no banco de dados:
 * - `register`: cadastra o único administrador/operador permitido (ou atualiza-o mediante sua senha válida); rejeita qualquer segundo operador com HTTP 409
 * - `reaccess`: autentica o único administrador/operador existente via nome + senha (>= 12 caracteres)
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

	if (action === 'verify') {
		const check = verifyAdminAuthToken(body?.authToken ?? '');
		const matchesId = !body?.adminId || check.payload?.adminId === body.adminId;
		const matchesSoleOperator =
			mergedAdmins.length === 0 ||
			mergedAdmins.some((adm) => adm?.adminId === check.payload?.adminId);
		const valid = Boolean(check.valid && matchesId && matchesSoleOperator);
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

		const existingSameAdmin =
			mergedAdmins.find(
				(adm) =>
					adm?.adminId === finalAdminId ||
					(typeof adm?.adminName === 'string' &&
						adm.adminName.trim().toLowerCase() === resolvedName.toLowerCase())
			) ?? null;

		const hasOtherRegisteredAdmin = mergedAdmins.some(
			(adm) => adm?.adminId && adm.adminId !== (existingSameAdmin?.adminId ?? finalAdminId)
		);

		if (
			hasOtherRegisteredAdmin ||
			(!existingSameAdmin && mergedAdmins.length >= MAX_ADMIN_OPERATORS)
		) {
			return json(
				{
					ok: false,
					code: 'ADMIN_LIMIT_REACHED',
					field: 'adminName',
					error: ADMIN_ALREADY_REGISTERED_ERR_MSG
				},
				{ status: 409 }
			);
		}

		const targetAdminId = existingSameAdmin?.adminId ?? finalAdminId;
		const credentialsToCheck = body?.storedCredentials ?? existingSameAdmin?.credentials ?? null;
		if (credentialsToCheck) {
			const passOk = verifyEncryptedAdminCredentials(body?.passwd ?? '', credentialsToCheck);
			if (!passOk) {
				return json(
					{
						ok: false,
						field: 'passwd',
						error: 'O único administrador/operador já está cadastrado e a senha informada não confere.'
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
				adminId: targetAdminId,
				adminName: resolvedName,
				credentials
			});

			const authToken = issueAdminAuthToken({
				adminId: targetAdminId,
				adminName: resolvedName
			});

			return json({
				ok: true,
				adminId: targetAdminId,
				adminName: resolvedName,
				role: 'admin',
				authToken,
				credentials,
				operator
			});
		} catch (err) {
			const isLimitErr = err?.message === ADMIN_ALREADY_REGISTERED_ERR_MSG;
			return json(
				{
					ok: false,
					code: isLimitErr ? 'ADMIN_LIMIT_REACHED' : null,
					error: err?.message || 'Erro ao registrar administrador/operador.'
				},
				{ status: isLimitErr ? 409 : 422 }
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
