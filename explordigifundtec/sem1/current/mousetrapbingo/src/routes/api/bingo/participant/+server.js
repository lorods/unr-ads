import { json } from '@sveltejs/kit';
import {
	DEFAULT_SESSION_ID,
	ORIGINALITY_ERROR_MESSAGE,
	PARTICIPANT_TYPE,
	PARTICIPATION_CREDIT_DISCLAIMER,
	PLAYER_BOARD_SIZE,
	REGISTERED_TOURNAMENT_TEAMS,
	SESSION_STATUS,
	buildMissingSessionErrorMsg,
	createBingoDatabase,
	extractBoardSelectionFromStates,
	normalizeSessionStatus,
	normalizeTiebreakerBoardMarkings
} from '$lib/db/bingoDatabase.js';
import { generateValidCardSelection, validateCardSelection } from '$lib/db/cardingSeed.js';
import {
	chkIndivEntryDiff,
	isParticipantNameLocked,
	isValidIndivEntryDiff,
	validateParticipantNameOriginality,
	validateParticipantRegistration,
	validateTournamentTeamAvailability
} from '$lib/db/participantValidation.js';
import {
	createEncryptedParticipantCredentials,
	deriveParticipantId,
	issueParticipantAuthToken,
	verifyEncryptedParticipantCredentials,
	verifyParticipantAuthToken
} from '$lib/server/participantCrypto.js';

/**
 * GET /api/bingo/participant
 * Retorna metadados de ingresso (equipes inscritas, aviso regulamentar),
 * valida originalidade de nome candidato server-side quando `candidateName` é fornecido,
 * ou retorna a situação atual da cartela quando `playerId` + `authToken` são informados.
 */
export async function GET({ url }) {
	const sessionId = (url.searchParams.get('sessionId') || DEFAULT_SESSION_ID).trim();
	const candidateName = url.searchParams.get('candidateName');
	const teamId = url.searchParams.get('teamId');
	const teamName = url.searchParams.get('teamName');
	const excludePlayerId = url.searchParams.get('excludePlayerId') || null;
	const playerId = url.searchParams.get('playerId');
	const authToken = url.searchParams.get('authToken');

	const db = createBingoDatabase({ sessionId });
	const [existence, snapshot] = await Promise.all([
		db.checkSessionExists(),
		db.getSessionSnapshot()
	]);

	let originality = null;
	if (candidateName !== null) {
		originality = validateParticipantNameOriginality(candidateName, snapshot.results, {
			excludePlayerId,
			includeRegisteredTeams: true
		});
	}

	let teamAvailability = null;
	if (teamId !== null || teamName !== null) {
		teamAvailability = validateTournamentTeamAvailability(
			{
				selectedTeamId: teamId ?? '',
				participantName: teamName ?? ''
			},
			snapshot.results
		);
	}

	let boardView = null;
	if (playerId && authToken) {
		const verified = verifyParticipantAuthToken(authToken);
		if (verified.valid && verified.payload?.playerId === playerId) {
			boardView = await db.getPlayerBoardView(playerId);
		}
	}

	return json({
		ok: true,
		sessionId,
		sessionExists: existence.exists,
		sessionStatus: existence.status ?? snapshot.session?.status ?? null,
		registeredTeams: REGISTERED_TOURNAMENT_TEAMS,
		disclaimer: PARTICIPATION_CREDIT_DISCLAIMER,
		originality,
		teamAvailability,
		boardView
	});
}

/**
 * POST /api/bingo/participant
 * Processa no backend:
 * - `register`: cadastramento participativo com criptografia de nome e senha + validação de originalidade (75%)
 * - `reaccess`: autenticação por nome/equipe + senha para reacesso à cartela em qualquer momento
 * - `update_board`: montagem/atualização das 10 cartas escolhidas (antes de "live")
 * - `mark_cards` / `toggle_mark`: marcação manual de cartas na cartela pelo participante
 * - `update_name`: atualização de nome antes de "live" com validação server-side de originalidade
 */
export async function POST({ request }) {
	let body;
	try {
		body = await request.json();
	} catch {
		return json({ ok: false, error: 'Corpo JSON inválido na requisição.' }, { status: 400 });
	}

	const action = body?.action || 'register';
	const sessionId = (body?.sessionId || DEFAULT_SESSION_ID).trim() || DEFAULT_SESSION_ID;
	const db = createBingoDatabase({ sessionId });
	const existence = await db.checkSessionExists();

	if (action === 'check_session') {
		return json({
			ok: true,
			sessionId,
			exists: existence.exists,
			sessionStatus: existence.status
		});
	}

	const effectiveStatus = body?.sessionStatus ?? existence.status ?? null;
	const isLocalClientConfirmedSession = Boolean(
		db.useLocalFallback && body?.sessionInitialized === true && effectiveStatus
	);
	const sessionExists = existence.exists || isLocalClientConfirmedSession;

	const MUTATING_ACTIONS = new Set([
		'register',
		'reaccess',
		'update_board',
		'mark_cards',
		'toggle_mark',
		'update_name'
	]);
	if (MUTATING_ACTIONS.has(action) && !sessionExists) {
		return json(
			{
				ok: false,
				code: 'SESSION_NOT_FOUND',
				error: buildMissingSessionErrorMsg(sessionId)
			},
			{ status: 404 }
		);
	}

	if (db.useLocalFallback && isLocalClientConfirmedSession) {
		db.hydrateLocalFallbackSession({
			status: effectiveStatus,
			thresholdDistanceMeters: Number(body?.thresholdDistanceMeters) || 1550,
			occurringEventIds: Array.isArray(body?.occurringEventIds)
				? body.occurringEventIds
				: undefined,
			dbInitializedAtMs:
				typeof body?.dbInitializedAtMs === 'number' && Number.isFinite(body.dbInitializedAtMs)
					? body.dbInitializedAtMs
					: undefined
		});
	}

	let snapshot = await db.getSessionSnapshot();

	const clientParticipants = Array.isArray(body?.existingParticipants)
		? body.existingParticipants
		: [];
	if (db.useLocalFallback && sessionExists && clientParticipants.length > 0) {
		const serverPlayersById = new Map(snapshot.results.map((r) => [r.playerId, r]));
		let hydratedAny = false;
		for (const cp of clientParticipants) {
			if (!cp?.playerId) continue;
			const serverExisting = serverPlayersById.get(cp.playerId);
			const cpSelected =
				Array.isArray(cp.selectedCardIds) && cp.selectedCardIds.length === PLAYER_BOARD_SIZE
					? cp.selectedCardIds
					: Array.isArray(cp.cardStates)
						? extractBoardSelectionFromStates(cp.cardStates).selectedCardIds
						: [];
			const cpMarked = Array.isArray(cp.markedCardIds) ? cp.markedCardIds : [];
			const serverMarked = Array.isArray(serverExisting?.markedCardIds)
				? serverExisting.markedCardIds
				: [];
			const markedDiffers =
				cpMarked.length !== serverMarked.length ||
				cpMarked.some((val, idx) => val !== serverMarked[idx]);
			const selectedDiffers =
				serverExisting &&
				Array.isArray(serverExisting.selectedCardIds) &&
				(cpSelected.length !== serverExisting.selectedCardIds.length ||
					cpSelected.some((val, idx) => val !== serverExisting.selectedCardIds[idx]));

			const cpTiebreaker = normalizeTiebreakerBoardMarkings(
				cp.tiebreakerBoardMarkings,
				PLAYER_BOARD_SIZE
			);
			const serverTiebreaker = normalizeTiebreakerBoardMarkings(
				serverExisting?.tiebreakerBoardMarkings,
				PLAYER_BOARD_SIZE
			);
			const tiebreakerDiffers = cpTiebreaker.some((val, idx) => val !== serverTiebreaker[idx]);

			const cpPremature = Array.isArray(cp.prematureMarkedCardIds)
				? cp.prematureMarkedCardIds
				: [];
			const serverPremature = Array.isArray(serverExisting?.prematureMarkedCardIds)
				? serverExisting.prematureMarkedCardIds
				: [];
			const prematureDiffers =
				cpPremature.length !== serverPremature.length ||
				cpPremature.some((val, idx) => val !== serverPremature[idx]);

			if (
				serverExisting &&
				!markedDiffers &&
				!selectedDiffers &&
				!tiebreakerDiffers &&
				!prematureDiffers
			) {
				continue;
			}

			if (
				cpSelected.length === PLAYER_BOARD_SIZE &&
				validateCardSelection(cpSelected, snapshot.cards).valid
			) {
				try {
					await db.initPlayer({
						playerId: cp.playerId,
						playerName: cp.playerName ?? serverExisting?.playerName ?? cp.playerId,
						selectedCardIds: cpSelected,
						participantType:
							cp.participantType ??
							serverExisting?.participantType ??
							PARTICIPANT_TYPE.INDIVIDUAL,
						teamId: cp.teamId ?? serverExisting?.teamId ?? null,
						markedCardIds: cpMarked,
						prematureMarkedCardIds: Array.isArray(cp.prematureMarkedCardIds)
							? cpPremature
							: undefined,
						tiebreakerBoardMarkings: Array.isArray(cp.tiebreakerBoardMarkings)
							? cpTiebreaker
							: undefined,
						credentials: cp.credentials ?? serverExisting?.credentials ?? null,
						enforceOriginality: false
					});
					hydratedAny = true;
				} catch {
					// Ignora falha de hidratação local de participante
				}
			}
		}
		if (hydratedAny) {
			snapshot = await db.getSessionSnapshot();
		}
	}
	const mergedParticipants = [...snapshot.results, ...clientParticipants];

	if (action === 'validate_name') {
		const originality = validateParticipantNameOriginality(
			body?.participantName ?? '',
			mergedParticipants,
			{
				excludePlayerId: body?.excludePlayerId ?? null,
				includeRegisteredTeams: true
			}
		);
		return json(
			{
				ok: originality.valid,
				...originality
			},
			{ status: originality.valid ? 200 : 422 }
		);
	}

	if (action === 'validate_team') {
		const teamAvailability = validateTournamentTeamAvailability(
			{
				selectedTeamId: body?.selectedTeamId ?? '',
				participantName: body?.participantName ?? '',
				team: body?.selectedTeam ?? null
			},
			mergedParticipants
		);
		return json(
			{
				ok: teamAvailability.valid,
				field: 'selectedTeamId',
				code: teamAvailability.valid ? null : 'TEAM_ALREADY_REGISTERED',
				...teamAvailability
			},
			{ status: teamAvailability.valid ? 200 : 409 }
		);
	}

	if (action === 'register') {
		const participantType =
			body?.participantType === PARTICIPANT_TYPE.TEAM
				? PARTICIPANT_TYPE.TEAM
				: PARTICIPANT_TYPE.INDIVIDUAL;

		const oldIndivName =
			participantType === PARTICIPANT_TYPE.INDIVIDUAL &&
				typeof body?.oldParticipantName === 'string'
				? body.oldParticipantName.trim()
				: '';
		const newIndivName =
			participantType === PARTICIPANT_TYPE.INDIVIDUAL &&
				typeof body?.newParticipantName === 'string'
				? body.newParticipantName.trim()
				: '';
		const isRenamingExistingIndividual = Boolean(
			participantType === PARTICIPANT_TYPE.INDIVIDUAL && oldIndivName
		);

		let existingIndividualToRename = null;
		let indivEntryDiff = null;

		if (isRenamingExistingIndividual) {
			existingIndividualToRename =
				mergedParticipants.find(
					(p) =>
						p?.participantType === PARTICIPANT_TYPE.INDIVIDUAL &&
						((body?.previousPlayerId && p.playerId === body.previousPlayerId) ||
							(body?.playerId && p.playerId === body.playerId) ||
							(typeof p?.playerName === 'string' &&
								p.playerName.trim().toLowerCase() === oldIndivName.toLowerCase()))
				) ?? null;

			indivEntryDiff = chkIndivEntryDiff(oldIndivName, newIndivName);
			if (!isValidIndivEntryDiff(indivEntryDiff)) {
				return json(
					{
						ok: false,
						field: 'newParticipantName',
						code: 'INVALID_INDIV_ENTRY_DIFF',
						entryDiff: indivEntryDiff,
						error:
							'O novo nome de participação avulsa deve ser diferente do atual (chkIndivEntryDiff deve retornar apenas ["id", "name"]).'
					},
					{ status: 422 }
				);
			}
		}

		const targetParticipantName = isRenamingExistingIndividual
			? newIndivName
			: (body?.participantName ?? '');

		const registrationValidation = validateParticipantRegistration({
			participantType,
			participantName: targetParticipantName,
			selectedTeamId: body?.selectedTeamId ?? '',
			selectedTeam: body?.selectedTeam ?? null,
			passwd: body?.passwd ?? '',
			sessionStatus: effectiveStatus,
			existingParticipants: mergedParticipants,
			excludePlayerId:
				participantType === PARTICIPANT_TYPE.INDIVIDUAL
					? (existingIndividualToRename?.playerId ?? body?.playerId ?? null)
					: null
		});

		if (!registrationValidation.valid) {
			return json(
				{
					ok: false,
					field: registrationValidation.field,
					code: registrationValidation.code ?? null,
					error: registrationValidation.error,
					conflictingName: registrationValidation.conflictingName ?? null,
					similarityRatio: registrationValidation.similarityRatio ?? 0
				},
				{ status: registrationValidation.code === 'TEAM_ALREADY_REGISTERED' ? 409 : 422 }
			);
		}

		const resolvedName = registrationValidation.resolvedName;
		const resolvedTeamId = registrationValidation.resolvedTeam?.id ?? null;
		const finalPlayerId = deriveParticipantId({
			participantName: resolvedName,
			participantType,
			teamId: resolvedTeamId
		});

		const existingPlayer =
			existingIndividualToRename ??
			mergedParticipants.find((p) => p?.playerId === finalPlayerId);

		if (existingPlayer?.credentials) {
			const passOk = verifyEncryptedParticipantCredentials(
				body?.passwd ?? '',
				existingPlayer.credentials
			);
			if (!passOk) {
				return json(
					{
						ok: false,
						field: 'passwd',
						error: 'Este participante já está cadastrado nesta sessão e a senha informada não confere.'
					},
					{ status: 403 }
				);
			}
		}

		if (
			existingPlayer &&
			isParticipantNameLocked(effectiveStatus) &&
			existingPlayer.playerName !== resolvedName
		) {
			return json(
				{
					ok: false,
					field: 'participantName',
					error: 'O nome de participação é inalterável após a sessão receber o estado "live".'
				},
				{ status: 409 }
			);
		}

		const credentials = createEncryptedParticipantCredentials({
			participantName: resolvedName,
			passwd: body.passwd,
			participantType,
			teamId: resolvedTeamId
		});

		const existingPlayerCards =
			Array.isArray(existingPlayer?.selectedCardIds) &&
				existingPlayer.selectedCardIds.length === PLAYER_BOARD_SIZE &&
				validateCardSelection(existingPlayer.selectedCardIds, snapshot.cards).valid
				? existingPlayer.selectedCardIds
				: Array.isArray(existingPlayer?.cardStates)
					? extractBoardSelectionFromStates(existingPlayer.cardStates).selectedCardIds
					: [];

		const bodyCardsValid =
			Array.isArray(body?.selectedCardIds) &&
			body.selectedCardIds.length === PLAYER_BOARD_SIZE &&
			validateCardSelection(body.selectedCardIds, snapshot.cards).valid;

		const selectedCardIds =
			existingPlayerCards.length === PLAYER_BOARD_SIZE
				? existingPlayerCards
				: bodyCardsValid
					? body.selectedCardIds
					: generateValidCardSelection(PLAYER_BOARD_SIZE, snapshot.cards);

		try {
			let initialized;
			const oldIdInServerDb =
				existingIndividualToRename?.playerId &&
					snapshot.results.some((r) => r.playerId === existingIndividualToRename.playerId)
					? existingIndividualToRename.playerId
					: null;

			if (isRenamingExistingIndividual && oldIdInServerDb) {
				const updatedResult = await db.updatePlayerName({
					playerId: oldIdInServerDb,
					newPlayerId: finalPlayerId,
					playerName: resolvedName,
					participantType,
					teamId: null,
					credentials
				});
				initialized = { result: updatedResult, score: null };
			} else {
				const resolvedInitialMarks = Array.isArray(existingPlayer?.markedCardIds)
					? existingPlayer.markedCardIds
					: Array.isArray(body?.markedCardIds)
						? body.markedCardIds
						: [];
				const resolvedInitialPremature = Array.isArray(existingPlayer?.prematureMarkedCardIds)
					? existingPlayer.prematureMarkedCardIds
					: Array.isArray(body?.prematureMarkedCardIds)
						? body.prematureMarkedCardIds
						: undefined;
				initialized = await db.initPlayer({
					playerId: finalPlayerId,
					playerName: resolvedName,
					selectedCardIds,
					participantType,
					teamId: resolvedTeamId,
					markedCardIds: resolvedInitialMarks,
					prematureMarkedCardIds: resolvedInitialPremature,
					tiebreakerBoardMarkings: Array.isArray(existingPlayer?.tiebreakerBoardMarkings)
						? existingPlayer.tiebreakerBoardMarkings
						: undefined,
					credentials,
					enforceOriginality: participantType === PARTICIPANT_TYPE.INDIVIDUAL
				});
			}

			const authToken = issueParticipantAuthToken({
				sessionId,
				playerId: finalPlayerId,
				participantName: resolvedName,
				participantType
			});

			const boardView = await db.getPlayerBoardView(finalPlayerId);

			return json({
				ok: true,
				sessionId,
				playerId: finalPlayerId,
				previousPlayerId: existingIndividualToRename?.playerId ?? null,
				entryDiff: indivEntryDiff,
				playerName: resolvedName,
				participantType,
				teamId: resolvedTeamId,
				nameLocked: isParticipantNameLocked(effectiveStatus),
				authToken,
				credentials,
				result: initialized.result,
				score: initialized.score,
				boardView
			});
		} catch (err) {
			const message = err?.message || ORIGINALITY_ERROR_MESSAGE;
			return json(
				{
					ok: false,
					error: message
				},
				{ status: 422 }
			);
		}
	}

	if (action === 'reaccess') {
		const participantType =
			body?.participantType === PARTICIPANT_TYPE.TEAM
				? PARTICIPANT_TYPE.TEAM
				: PARTICIPANT_TYPE.INDIVIDUAL;
		const resolvedTeam = REGISTERED_TOURNAMENT_TEAMS.find(
			(t) => t.id === body?.selectedTeamId || t.name === body?.participantName
		);
		const lookupName =
			participantType === PARTICIPANT_TYPE.TEAM && resolvedTeam
				? resolvedTeam.name
				: (body?.participantName ?? '').trim();
		const targetPlayerId =
			body?.playerId ||
			deriveParticipantId({
				participantName: lookupName,
				participantType,
				teamId: resolvedTeam?.id ?? body?.selectedTeamId ?? null
			});

		const existingPlayer =
			mergedParticipants.find(
				(p) =>
					p?.playerId === targetPlayerId ||
					(lookupName &&
						typeof p?.playerName === 'string' &&
						p.playerName.trim().toLowerCase() === lookupName.toLowerCase())
			) ?? null;

		const credentialsToVerify = body?.storedCredentials ?? existingPlayer?.credentials ?? null;
		if (!credentialsToVerify) {
			return json(
				{
					ok: false,
					field: 'participantName',
					error: 'Participante não encontrado nesta sessão.'
				},
				{ status: 404 }
			);
		}

		const validPasswd = verifyEncryptedParticipantCredentials(
			body?.passwd ?? '',
			credentialsToVerify
		);
		if (!validPasswd) {
			return json(
				{
					ok: false,
					field: 'passwd',
					error: 'Senha incorreta para o participante informado.'
				},
				{ status: 403 }
			);
		}

		const finalId = existingPlayer?.playerId ?? targetPlayerId;
		const finalName = existingPlayer?.playerName ?? lookupName;
		const finalType = existingPlayer?.participantType ?? participantType;

		const authToken = issueParticipantAuthToken({
			sessionId,
			playerId: finalId,
			participantName: finalName,
			participantType: finalType
		});

		const boardView = await db.getPlayerBoardView(finalId);

		return json({
			ok: true,
			sessionId,
			playerId: finalId,
			playerName: finalName,
			participantType: finalType,
			teamId: existingPlayer?.teamId ?? resolvedTeam?.id ?? null,
			nameLocked: isParticipantNameLocked(effectiveStatus),
			authToken,
			boardView
		});
	}

	// Operações autenticadas sobre a cartela do participante (update_board, mark_cards, toggle_mark, update_name)
	const playerId = body?.playerId;
	const tokenCheck = verifyParticipantAuthToken(body?.authToken ?? '');
	const existingPlayer = mergedParticipants.find((p) => p?.playerId === playerId);
	const passCheck =
		body?.passwd &&
		(body?.storedCredentials || existingPlayer?.credentials) &&
		verifyEncryptedParticipantCredentials(
			body.passwd,
			body.storedCredentials ?? existingPlayer?.credentials
		);

	if ((!tokenCheck.valid || tokenCheck.payload?.playerId !== playerId) && !passCheck) {
		return json(
			{
				ok: false,
				error: 'Autenticação criptográfica inválida. Forneça sua senha para acessar a cartela.'
			},
			{ status: 401 }
		);
	}

	try {
		if (action === 'update_board') {
			const updated = await db.updatePlayerBoard({
				playerId,
				selectedCardIds: body?.selectedCardIds ?? []
			});
			const boardView = await db.getPlayerBoardView(playerId);
			return json({ ok: true, ...updated, boardView });
		}

		if (action === 'mark_cards') {
			if (
				normalizeSessionStatus(effectiveStatus) === SESSION_STATUS.FINISHED ||
				normalizeSessionStatus(snapshot.session?.status) === SESSION_STATUS.FINISHED
			) {
				return json(
					{
						ok: false,
						code: 'SESSION_FINISHED',
						error:
							'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").'
					},
					{ status: 409 }
				);
			}
			const updated = await db.updatePlayerMarkedCards({
				playerId,
				markedCardIds: body?.markedCardIds ?? []
			});
			const boardView = await db.getPlayerBoardView(playerId);
			return json({
				ok: true,
				bingoClaimed: Boolean(updated?.bingoClaimed),
				sessionStatus: updated?.sessionStatus ?? boardView?.sessionStatus ?? effectiveStatus,
				result: updated,
				boardView
			});
		}

		if (action === 'toggle_mark') {
			if (
				normalizeSessionStatus(effectiveStatus) === SESSION_STATUS.FINISHED ||
				normalizeSessionStatus(snapshot.session?.status) === SESSION_STATUS.FINISHED
			) {
				return json(
					{
						ok: false,
						code: 'SESSION_FINISHED',
						error:
							'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").'
					},
					{ status: 409 }
				);
			}
			const updated = await db.togglePlayerCardMark({
				playerId,
				cardId: Number(body?.cardId)
			});
			const boardView = await db.getPlayerBoardView(playerId);
			return json({
				ok: true,
				bingoClaimed: Boolean(updated?.bingoClaimed),
				sessionStatus: updated?.sessionStatus ?? boardView?.sessionStatus ?? effectiveStatus,
				result: updated,
				boardView
			});
		}

		if (action === 'update_name') {
			const updated = await db.updatePlayerName({
				playerId,
				playerName: body?.participantName ?? '',
				participantType: body?.participantType,
				teamId: body?.selectedTeamId ?? null
			});
			const boardView = await db.getPlayerBoardView(playerId);
			return json({ ok: true, result: updated, boardView });
		}

		return json({ ok: false, error: `Ação desconhecida: '${action}'.` }, { status: 400 });
	} catch (err) {
		return json(
			{
				ok: false,
				error: err?.message || 'Erro ao processar operação da cartela.'
			},
			{ status: 422 }
		);
	}
}
