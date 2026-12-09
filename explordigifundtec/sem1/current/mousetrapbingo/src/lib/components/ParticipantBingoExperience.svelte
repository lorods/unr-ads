<script>
	import {onMount} from 'svelte';
	import {
		BINGO_CARDS_SEED,
		PLAYER_BOARD_SIZE,
		TOTAL_BINGO_CARDS,
		generateValidCardSelection,
		validateCardSelection
	} from '$lib/db/cardingSeed.js';
	import {
		CARD_STATE,
		DEFAULT_SESSION_ID,
		ORIGINALITY_ERROR_MESSAGE,
		PARTICIPANT_TYPE,
		PARTICIPATION_CREDIT_DISCLAIMER,
		REGISTERED_TOURNAMENT_TEAMS,
		SESSION_STATUS,
		buildMissingSessionErrorMsg,
		createBingoDatabase,
		extractBoardSelectionFromStates,
		extractParticipantTiebreakerProfile,
		formatRelativeMarkingEpoch,
		normalizeSessionStatus,
		normalizeTiebreakerBoardMarkings,
		reconcilePrematureMarkedCardIds
	} from '$lib/db/bingoDatabase.js';
	import {
		TEAM_ALREADY_REGISTERED_ERROR_MESSAGE,
		chkIndivEntryDiff,
		isParticipantNameLocked,
		isValidIndivEntryDiff,
		validateParticipantNameOriginality,
		validateParticipantRegistration,
		validateTournamentTeamAvailability
	} from '$lib/db/participantValidation.js';
	import {isFirebaseConfigured} from '$lib/firebase/client.js';

	/** @type {{ initialTab?: 'session' | 'board_inspector' | 'history' }} */
	let {initialTab = 'session'} = $props();

	const GUEST_BOARD_CACHE_KEY = 'mousetrapbingo_guest_board_cache';

	let activeSpaView = $state(initialTab);
	let sessionId = $state(DEFAULT_SESSION_ID);
	let activeSessionId = $state(DEFAULT_SESSION_ID);
	let sessionValidationStatus = $state('checking'); // 'checking' | 'exists' | 'missing'
	let sessionValidationMsg = $state('');
	let sessionValidationSeq = 0;
	let forceLocalMode = $state(!isFirebaseConfigured);

	let snapshot = $state({
		initialized: false,
		sessionId: DEFAULT_SESSION_ID,
		persistenceMode: !isFirebaseConfigured ? 'local' : 'firestore',
		session: null,
		registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({...t})),
		cards: BINGO_CARDS_SEED.map((c) => ({...c, cardexcludes: [...c.cardexcludes]})),
		results: [],
		leaderboard: [],
		winners: [],
		completedPlayers: [],
		logs: []
	});

	// Estado de autenticação e identidade do participante conectado na sessão
	let connectedParticipant = $state(null); // { playerId, playerName, participantType, teamId, authToken, credentials }
	let showIdentityDialog = $state(false);
	let dialogMode = $state('register'); // 'register' | 'reaccess'

	// Estado do diálogo de fornecimento de equipe/usuário (Requisito F & E)
	// Toggle: esquerda = false ('team' — Equipe do Torneio), direita = true ('individual' — Participação Avulsa)
	let isAvulsoToggleRight = $state(false);
	let selectedTeamId = $state(REGISTERED_TOURNAMENT_TEAMS[0]?.id ?? 'alfa_racing');
	let customParticipantName = $state('');
	let showNewIndividualNameField = $state(false);
	let newCustomParticipantName = $state('');
	let newIndividualNameError = $state('');
	let passwdInput = $state('');
	let dialogServerError = $state('');
	let teamRegistrationError = $state('');
	let dialogSubmitting = $state(false);

	// Cartela temporária em cache (independente de sessão, exclusiva para estado sem autenticação)
	let guestSelectedCardIds = $state(generateValidCardSelection(PLAYER_BOARD_SIZE));
	let guestMarkedCardIds = $state([]);
	let guestPrematureMarkedCardIds = $state([]);
	let hasGuestCacheDraft = $state(false);

	// Cartela autenticada (isolada por sessão; nunca transferida para outra sessão)
	let authSelectedCardIds = $state([]);
	let authMarkedCardIds = $state([]);
	let authPrematureMarkedCardIds = $state([]);

	let boardFilterMode = $state('all'); // 'all' | 'chosen' | 'unselected' | 'marked_occurred' | 'premature_occurred' | 'unmarked_occurred'
	let lastSyncedPlayerId = null;
	let lastSyncedBoardSignature = '';

	// Histórico de sessões anteriores (Requisito E)
	let previousSessions = $state([]);
	let loadingHistory = $state(false);
	let expandedHistorySessionId = $state(null);

	// Feedback geral da UI
	let busyAction = $state('');
	let feedbackMessage = $state('');
	let feedbackType = $state('info'); // 'info' | 'success' | 'error'

	let dbInstance = null;
	let unsubscribeSnapshot = null;

	let participantType = $derived(
		isAvulsoToggleRight ? PARTICIPANT_TYPE.INDIVIDUAL : PARTICIPANT_TYPE.TEAM
	);

	let normalizedSessionInput = $derived(
		(sessionId || DEFAULT_SESSION_ID).trim() || DEFAULT_SESSION_ID
	);

	let hasPendingSessionChange = $derived(normalizedSessionInput !== activeSessionId);

	let isSessionUnavailable = $derived(
		hasPendingSessionChange ||
		sessionValidationStatus !== 'exists' ||
		!snapshot.initialized ||
		snapshot.sessionId !== normalizedSessionInput
	);

	let currentSessionStatus = $derived(
		snapshot.initialized ? (normalizeSessionStatus(snapshot.session?.status) ?? 'lobby') : null
	);

	let isSessionFinished = $derived(currentSessionStatus === SESSION_STATUS.FINISHED);

	let nameIsLockedBySession = $derived(isParticipantNameLocked(currentSessionStatus));

	let isViewingAuthenticatedBoard = $derived(
		Boolean(!isSessionUnavailable && connectedParticipant)
	);

	let activeSelectedCardIds = $derived(
		isViewingAuthenticatedBoard ? authSelectedCardIds : guestSelectedCardIds
	);

	let activeMarkedCardIds = $derived(
		isViewingAuthenticatedBoard ? authMarkedCardIds : guestMarkedCardIds
	);

	let activePrematureMarkedCardIds = $derived(
		isViewingAuthenticatedBoard ? authPrematureMarkedCardIds : guestPrematureMarkedCardIds
	);

	// Bloqueia alterações tanto no cache quanto no banco enquanto a sessão não existir;
	// se a sessão existir e o usuário não estiver autenticado, libera a montagem no cache independente do status da sessão.
	let canEditBoardSelection = $derived(
		!isSessionUnavailable && (!isViewingAuthenticatedBoard || !nameIsLockedBySession)
	);

	// Impede que o participante marque/desmarque cartas da cartela quando a sessão não existir ou após o encerramento da sessão ('finished').
	let canToggleCardMarks = $derived(!isSessionUnavailable && !isSessionFinished);

	let canMutateDb = $derived(!isSessionUnavailable);

	// Ciclo de vida em 4 estágios (Requisitos A, B, C, D)
	let lifecycleStage = $derived.by(() => {
		if (!snapshot.initialized || currentSessionStatus === SESSION_STATUS.CREATED) {
			return {
				code: 'a_waiting_creation_or_lobby',
				stepIndex: 1,
				badge: 'ESTÁGIO A / B — AGUARDANDO CRIAÇÃO / ATIVAÇÃO DO LOBBY',
				title: !snapshot.initialized
					? 'Aguardando criação da próxima sessão do bingo (até receber o estado de lobby)'
					: 'Sessão criada! Aguardando ativação da sessão do bingo para o estado de lobby',
				description: !snapshot.initialized
					? 'A próxima sessão ainda não foi inicializada pelo administrador. Assim que a sessão for criada e entrar em lobby, você poderá montar e confirmar sua cartela de 10 cartas.'
					: 'O documento da sessão já foi criado e aguarda ativação para o estado de lobby. Você já pode cadastrar/autenticar sua equipe ou participação avulsa.'
			};
		}
		if (currentSessionStatus === SESSION_STATUS.LOBBY) {
			return {
				code: 'b_c_lobby_waiting_live',
				stepIndex: 2,
				badge: 'ESTÁGIO B & C — SESSÃO EM LOBBY (AGUARDANDO INÍCIO "LIVE")',
				title: 'Lobby da sessão ativo! Monte sua cartela enquanto aguarda o início ("live")',
				description:
					'Os participantes agora estão no lobby. Forneça seu nome de equipe/usuário e senha para montar sua cartela de 10 eventos. O nome permanece editável até a sessão receber o estado "live".'
			};
		}
		if (currentSessionStatus === SESSION_STATUS.LIVE) {
			return {
				code: 'c_d_live_waiting_finished',
				stepIndex: 3,
				badge: 'ESTÁGIO C & D — SESSÃO EM ANDAMENTO ("LIVE" • AGUARDANDO "FINISHED")',
				title: 'Bingo em andamento ("live")! Marque sua cartela e acompanhe as ocorrências até a finalização',
				description:
					'A sessão recebeu o estado "live" (nomes de participação agora estão congelados). Marque seus cards conforme as ocorrências; marcar o último acerto pendente da cartela preenchida reivindica o Bingo e encerra a sessão (caso não seja encerrada manualmente pelo operador).'
			};
		}
		return {
			code: 'd_finished',
			stepIndex: 4,
			badge: 'ESTÁGIO D — SESSÃO FINALIZADA ("FINISHED")',
			title: 'Sessão do bingo finalizada ("finished")!',
			description:
				'Confira abaixo o resultado consolidado da sua cartela (cards escolhidos, não selecionados, marcados e não marcados que se concretizaram), o placar final e o histórico de sessões anteriores.'
		};
	});

	// Participante avulso já cadastrado cujo nome corresponde ao preenchido no campo #custom-participant-name (CHECKPOINT 4.3)
	let existingRegisteredIndividualMatch = $derived.by(() => {
		const trimmed = customParticipantName.trim().toLowerCase();
		if (!trimmed) return null;
		return (
			getEffectiveSessionParticipants().find(
				(r) =>
					r?.participantType === PARTICIPANT_TYPE.INDIVIDUAL &&
					typeof (r.playerName ?? r.name) === 'string' &&
					(r.playerName ?? r.name).trim().toLowerCase() === trimmed
			) ?? null
		);
	});

	// Validação reativa de originalidade (75% das palavras) para participação avulsa (Requisito F)
	let clientOriginalityCheck = $derived.by(() => {
		if (dialogMode === 'reaccess') {
			return {valid: true, error: null, conflictingName: null, similarityRatio: 0};
		}
		if (participantType !== PARTICIPANT_TYPE.INDIVIDUAL) {
			return {valid: true, error: null, conflictingName: null, similarityRatio: 0};
		}
		const trimmed = customParticipantName.trim();
		if (!trimmed) {
			return {valid: false, error: null, conflictingName: null, similarityRatio: 0};
		}
		return validateParticipantNameOriginality(trimmed, getEffectiveSessionParticipants(), {
			excludePlayerId: existingRegisteredIndividualMatch?.playerId ?? null,
			includeRegisteredTeams: true
		});
	});

	let originalityLabelError = $derived.by(() => {
		if (dialogMode === 'reaccess' || participantType !== PARTICIPANT_TYPE.INDIVIDUAL) {
			return null;
		}
		if (!showNewIndividualNameField && dialogServerError === ORIGINALITY_ERROR_MESSAGE) {
			return ORIGINALITY_ERROR_MESSAGE;
		}
		if (customParticipantName.trim().length > 0 && !clientOriginalityCheck.valid) {
			return clientOriginalityCheck.error;
		}
		return null;
	});

	// Validação reativa do novo nome de participante avulso (CHECKPOINT 4.3)
	let currentIndivEntryDiff = $derived.by(() => {
		if (!showNewIndividualNameField) return [];
		return chkIndivEntryDiff(customParticipantName.trim(), newCustomParticipantName.trim());
	});

	let isCurrentIndivDiffValid = $derived(isValidIndivEntryDiff(currentIndivEntryDiff));

	let newIndividualOriginalityCheck = $derived.by(() => {
		if (!showNewIndividualNameField || participantType !== PARTICIPANT_TYPE.INDIVIDUAL) {
			return {valid: true, error: null, conflictingName: null, similarityRatio: 0};
		}
		const trimmedNew = newCustomParticipantName.trim();
		if (!trimmedNew) {
			return {valid: false, error: null, conflictingName: null, similarityRatio: 0};
		}
		return validateParticipantNameOriginality(trimmedNew, getEffectiveSessionParticipants(), {
			excludePlayerId: existingRegisteredIndividualMatch?.playerId ?? null,
			includeRegisteredTeams: true
		});
	});

	let newIndividualLabelError = $derived.by(() => {
		if (
			!showNewIndividualNameField ||
			dialogMode !== 'register' ||
			participantType !== PARTICIPANT_TYPE.INDIVIDUAL
		) {
			return null;
		}
		if (newIndividualNameError) {
			return newIndividualNameError;
		}
		const trimmedNew = newCustomParticipantName.trim();
		if (!trimmedNew) {
			return null;
		}
		if (
			trimmedNew.toLowerCase() === customParticipantName.trim().toLowerCase() ||
			!isCurrentIndivDiffValid
		) {
			if (!newIndividualOriginalityCheck.valid) {
				return newIndividualOriginalityCheck.error;
			}
			return 'Erro: o novo nome deve ser diferente do seu nome atual (chkIndivEntryDiff deve retornar ["id", "name"]).';
		}
		if (!newIndividualOriginalityCheck.valid) {
			return newIndividualOriginalityCheck.error;
		}
		return null;
	});

	// Registro atual do participante conectado dentro de snapshot.results
	let currentPlayerRecord = $derived.by(() => {
		if (!connectedParticipant?.playerId) return null;
		return (
			snapshot.results.find((r) => r.playerId === connectedParticipant.playerId) ?? null
		);
	});

	let currentPlayerScore = $derived.by(() => {
		if (!connectedParticipant?.playerId) return null;
		return (
			snapshot.leaderboard.find((s) => s.playerId === connectedParticipant.playerId) ?? null
		);
	});

	// Visão situacional completa dos 20 cards para a equipe/usuário conectado ou rascunho em cache (Requisito E)
	let situationalBoard = $derived.by(() => {
		const occurringSet = new Set(snapshot.session?.occurringEventIds ?? []);
		const hasRecord = Boolean(isViewingAuthenticatedBoard && currentPlayerRecord);

		let selectedIds = activeSelectedCardIds;
		if (
			isViewingAuthenticatedBoard &&
			nameIsLockedBySession &&
			hasRecord &&
			Array.isArray(currentPlayerRecord.cardStates)
		) {
			const extracted = extractBoardSelectionFromStates(currentPlayerRecord.cardStates);
			selectedIds = extracted.selectedCardIds;
		}

		const sortedSelectedForSlots = [...selectedIds].sort((a, b) => a - b);
		const slotByCardId = new Map(sortedSelectedForSlots.map((id, idx) => [id, idx]));
		const recordTiebreaker = hasRecord
			? normalizeTiebreakerBoardMarkings(
				currentPlayerRecord.tiebreakerBoardMarkings,
				PLAYER_BOARD_SIZE
			)
			: [];
		const selectedSet = new Set(selectedIds);
		const rawMarkedIds =
			!isViewingAuthenticatedBoard || !nameIsLockedBySession || !hasRecord
				? activeMarkedCardIds
				: (currentPlayerRecord?.markedCardIds ?? activeMarkedCardIds);
		const markedSet = new Set(rawMarkedIds.filter((id) => selectedSet.has(id)));
		const rawPrematureIds =
			!isViewingAuthenticatedBoard || !hasRecord
				? activePrematureMarkedCardIds
				: Array.isArray(currentPlayerRecord?.prematureMarkedCardIds)
					? currentPlayerRecord.prematureMarkedCardIds
					: activePrematureMarkedCardIds;
		const rawPrematureSet = new Set(rawPrematureIds);

		const allCards = snapshot.cards.map((card) => {
			const isSelected = selectedSet.has(card.id);
			const isMarked = markedSet.has(card.id);
			const hasOccurred = occurringSet.has(card.id);
			const isValidatedInRecord =
				hasRecord &&
				Array.isArray(currentPlayerRecord?.cardStates) &&
				currentPlayerRecord.cardStates[card.id] === CARD_STATE.MATCHED;
			const isPrematureMark =
				isSelected &&
				isMarked &&
				(!hasOccurred ||
					rawPrematureSet.has(card.id) ||
					(hasRecord &&
						Array.isArray(currentPlayerRecord?.cardStates) &&
						!isValidatedInRecord));
			const isEffectiveMark = isSelected && isMarked && hasOccurred && !isPrematureMark;
			const isPrematureAndOccurred = isSelected && isMarked && hasOccurred && isPrematureMark;
			const boardSlotIndex = slotByCardId.has(card.id) ? slotByCardId.get(card.id) : null;
			const markingEpochMs =
				hasRecord && isEffectiveMark && boardSlotIndex !== null
					? (recordTiebreaker[boardSlotIndex] ?? null)
					: null;

			let statusKey = 'unselected_not_occurred';
			let statusLabel = 'Não selecionado • Não ocorreu';
			if (isSelected) {
				if (isEffectiveMark) {
					statusKey = 'marked_and_occurred';
					statusLabel = 'Escolhido • Marcado após ocorrência • Concretizado ✓';
				} else if (isPrematureAndOccurred) {
					statusKey = 'premature_marked_and_occurred';
					statusLabel =
						'Escolhido • Marcação precoce SEM EFEITO (evento já ocorreu — desmarque e remarque para validar) ⚠️';
				} else if (isMarked && !hasOccurred) {
					statusKey = 'marked_not_occurred';
					statusLabel = 'Escolhido • Marcação precoce (sem efeito) • Evento ainda não ocorreu';
				} else if (!isMarked && hasOccurred) {
					statusKey = 'unmarked_and_occurred';
					statusLabel = 'Escolhido • Não marcado • Concretizado na sessão ⚡';
				} else {
					statusKey = 'unmarked_not_occurred';
					statusLabel = 'Escolhido • Não marcado • Aguardando ocorrência';
				}
			} else if (hasOccurred) {
				statusKey = 'unselected_and_occurred';
				statusLabel = 'Não selecionado na cartela • Concretizado na sessão';
			}

			return {
				...card,
				isSelected,
				isMarked,
				isPrematureMark,
				isEffectiveMark,
				isPrematureAndOccurred,
				hasOccurred,
				boardSlotIndex,
				markingEpochMs,
				statusKey,
				statusLabel
			};
		});

		const chosenCards = allCards.filter((c) => c.isSelected);
		const unselectedCards = allCards.filter((c) => !c.isSelected);

		return {
			allCards,
			chosenCards,
			unselectedCards,
			markedAndOccurred: chosenCards.filter((c) => c.isEffectiveMark),
			prematureMarkedAndOccurred: chosenCards.filter((c) => c.isPrematureAndOccurred),
			markedAndNotOccurred: chosenCards.filter((c) => c.isMarked && !c.hasOccurred),
			unmarkedAndOccurred: chosenCards.filter((c) => !c.isMarked && c.hasOccurred),
			unmarkedAndNotOccurred: chosenCards.filter((c) => !c.isMarked && !c.hasOccurred),
			unselectedAndOccurred: unselectedCards.filter((c) => c.hasOccurred),
			unselectedAndNotOccurred: unselectedCards.filter((c) => !c.hasOccurred)
		};
	});

	let draftSelectionValidation = $derived(
		validateCardSelection(activeSelectedCardIds, snapshot.cards)
	);

	let filteredInspectorCards = $derived.by(() => {
		if (boardFilterMode === 'chosen') return situationalBoard.chosenCards;
		if (boardFilterMode === 'unselected') return situationalBoard.unselectedCards;
		if (boardFilterMode === 'marked_occurred') return situationalBoard.markedAndOccurred;
		if (boardFilterMode === 'premature_occurred')
			return situationalBoard.prematureMarkedAndOccurred;
		if (boardFilterMode === 'unmarked_occurred') return situationalBoard.unmarkedAndOccurred;
		return situationalBoard.allCards;
	});

	function getParticipantStorageKey(sessId) {
		return `mousetrapbingo_participant_auth_${sessId}`;
	}

	function sanitizeCachedCardIds(rawIds, maxLen = PLAYER_BOARD_SIZE) {
		if (!Array.isArray(rawIds)) return [];
		const unique = [];
		const seen = new Set();
		for (const id of rawIds) {
			if (
				Number.isInteger(id) &&
				id >= 0 &&
				id < TOTAL_BINGO_CARDS &&
				!seen.has(id) &&
				unique.length < maxLen
			) {
				seen.add(id);
				unique.push(id);
			}
		}
		return unique.sort((a, b) => a - b);
	}

	function readGuestBoardCache() {
		if (typeof window === 'undefined' || !window.localStorage) return null;
		try {
			const raw = window.localStorage.getItem(GUEST_BOARD_CACHE_KEY);
			if (!raw) return null;
			const parsed = JSON.parse(raw);
			const selectedCardIds = sanitizeCachedCardIds(parsed?.selectedCardIds, PLAYER_BOARD_SIZE);
			const selectedSet = new Set(selectedCardIds);
			const markedCardIds = sanitizeCachedCardIds(parsed?.markedCardIds, PLAYER_BOARD_SIZE).filter(
				(id) => selectedSet.has(id)
			);
			const markedSet = new Set(markedCardIds);
			const prematureMarkedCardIds = sanitizeCachedCardIds(
				parsed?.prematureMarkedCardIds,
				PLAYER_BOARD_SIZE
			).filter((id) => markedSet.has(id));
			return {
				selectedCardIds,
				markedCardIds,
				prematureMarkedCardIds,
				hasCustomDraft: Boolean(parsed?.hasCustomDraft)
			};
		} catch {
			return null;
		}
	}

	function hydrateGuestBoardFromCache(cardsCatalog = snapshot.cards) {
		const cached = readGuestBoardCache();
		if (cached) {
			guestSelectedCardIds = cached.selectedCardIds;
			guestMarkedCardIds = cached.markedCardIds;
			guestPrematureMarkedCardIds = cached.prematureMarkedCardIds;
			hasGuestCacheDraft = cached.hasCustomDraft;
			return;
		}
		// Gera apenas em memória se ainda não há cache gravado; só persiste quando o usuário editar em uma sessão existente.
		if (guestSelectedCardIds.length === 0) {
			guestSelectedCardIds = generateValidCardSelection(PLAYER_BOARD_SIZE, cardsCatalog);
		}
		guestMarkedCardIds = [];
		guestPrematureMarkedCardIds = [];
		hasGuestCacheDraft = false;
	}

	function saveGuestBoardCache(
		selectedCardIds,
		markedCardIds,
		prematureMarkedCardIds = guestPrematureMarkedCardIds
	) {
		if (isSessionUnavailable) return;
		if (typeof window === 'undefined' || !window.localStorage) return;
		try {
			const cleanSelected = sanitizeCachedCardIds(selectedCardIds, PLAYER_BOARD_SIZE);
			const selectedSet = new Set(cleanSelected);
			const cleanMarked = sanitizeCachedCardIds(markedCardIds, PLAYER_BOARD_SIZE).filter((id) =>
				selectedSet.has(id)
			);
			const markedSet = new Set(cleanMarked);
			const cleanPremature = sanitizeCachedCardIds(
				prematureMarkedCardIds,
				PLAYER_BOARD_SIZE
			).filter((id) => markedSet.has(id));
			window.localStorage.setItem(
				GUEST_BOARD_CACHE_KEY,
				JSON.stringify({
					selectedCardIds: cleanSelected,
					markedCardIds: cleanMarked,
					prematureMarkedCardIds: cleanPremature,
					hasCustomDraft: true,
					updatedAt: new Date().toISOString()
				})
			);
		} catch {
			// Ignora falha de gravação em localStorage
		}
	}

	function clearGuestBoardCache(cardsCatalog = snapshot.cards) {
		if (typeof window !== 'undefined' && window.localStorage) {
			try {
				window.localStorage.removeItem(GUEST_BOARD_CACHE_KEY);
			} catch {
				// Ignora falha ao limpar cache
			}
		}
		guestSelectedCardIds = generateValidCardSelection(PLAYER_BOARD_SIZE, cardsCatalog);
		guestMarkedCardIds = [];
		guestPrematureMarkedCardIds = [];
		hasGuestCacheDraft = false;
	}

	function showFeedback(message, type = 'info') {
		feedbackMessage = message;
		feedbackType = type;
	}

	function restoreConnectedParticipant(sessId) {
		if (typeof window === 'undefined' || !window.localStorage) return;
		try {
			const raw = window.localStorage.getItem(getParticipantStorageKey(sessId));
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && parsed.playerId) {
					connectedParticipant = parsed;
					isAvulsoToggleRight = parsed.participantType === PARTICIPANT_TYPE.INDIVIDUAL;
					if (parsed.teamId) selectedTeamId = parsed.teamId;
					if (parsed.participantType === PARTICIPANT_TYPE.INDIVIDUAL) {
						customParticipantName = parsed.playerName ?? '';
					}
					return;
				}
			}
		} catch {
			// Ignora erro de leitura
		}
		connectedParticipant = null;
	}

	function persistConnectedParticipant(sessId, participantObj) {
		connectedParticipant = participantObj;
		if (typeof window === 'undefined' || !window.localStorage) return;
		try {
			if (!participantObj) {
				window.localStorage.removeItem(getParticipantStorageKey(sessId));
			} else {
				window.localStorage.setItem(
					getParticipantStorageKey(sessId),
					JSON.stringify(participantObj)
				);
			}
		} catch {
			// Ignora falha de escrita
		}
	}

	function connectDatabase(targetSessionId = sessionId) {
		if (unsubscribeSnapshot) {
			unsubscribeSnapshot();
			unsubscribeSnapshot = null;
		}

		lastSyncedPlayerId = null;
		lastSyncedBoardSignature = '';
		authSelectedCardIds = [];
		authMarkedCardIds = [];
		authPrematureMarkedCardIds = [];

		const cleanSessionId = (targetSessionId || DEFAULT_SESSION_ID).trim() || DEFAULT_SESSION_ID;
		activeSessionId = cleanSessionId;
		restoreConnectedParticipant(cleanSessionId);
		if (!connectedParticipant) {
			hydrateGuestBoardFromCache(snapshot.cards);
		}

		dbInstance = createBingoDatabase({
			sessionId: cleanSessionId,
			useLocalFallback: forceLocalMode || !isFirebaseConfigured
		});

		unsubscribeSnapshot = dbInstance.subscribe(
			(nextSnap) => {
				snapshot = nextSnap;
				if (nextSnap.sessionId === normalizedSessionInput) {
					if (nextSnap.initialized) {
						sessionValidationStatus = 'exists';
						sessionValidationMsg = '';
					} else {
						sessionValidationStatus = 'missing';
						sessionValidationMsg = buildMissingSessionErrorMsg(
							cleanSessionId,
							'a cartela em cache ou itens do banco de dados'
						);
					}
				}

				if (!nextSnap.initialized) {
					lastSyncedPlayerId = null;
					lastSyncedBoardSignature = '';
					authSelectedCardIds = [];
					authMarkedCardIds = [];
					authPrematureMarkedCardIds = [];
					if (connectedParticipant) {
						connectedParticipant = null;
					}
					if (showIdentityDialog) {
						showIdentityDialog = false;
					}
					hydrateGuestBoardFromCache(nextSnap.cards);
				} else if (connectedParticipant?.playerId) {
					const activeId = connectedParticipant.playerId;
					const found = nextSnap.results.find((r) => r.playerId === activeId);
					if (found && Array.isArray(found.cardStates)) {
						const {selectedCardIds} = extractBoardSelectionFromStates(found.cardStates);
						const incomingSignature = selectedCardIds.join(',');
						const isPlayerSwitch = lastSyncedPlayerId !== activeId;
						const isExternalBoardUpdate =
							incomingSignature !== lastSyncedBoardSignature &&
							(authSelectedCardIds.length === 0 ||
								authSelectedCardIds.length === PLAYER_BOARD_SIZE);
						const sessionLocked = isParticipantNameLocked(
							normalizeSessionStatus(nextSnap.session?.status)
						);

						if (
							selectedCardIds.length === PLAYER_BOARD_SIZE &&
							(isPlayerSwitch || isExternalBoardUpdate || sessionLocked)
						) {
							authSelectedCardIds = [...selectedCardIds];
							lastSyncedBoardSignature = incomingSignature;
						}
						if (isPlayerSwitch || Array.isArray(found.markedCardIds)) {
							authMarkedCardIds = Array.isArray(found.markedCardIds)
								? [...found.markedCardIds]
								: [];
						}
						if (isPlayerSwitch || Array.isArray(found.prematureMarkedCardIds)) {
							authPrematureMarkedCardIds = Array.isArray(found.prematureMarkedCardIds)
								? [...found.prematureMarkedCardIds]
								: [];
						}
						lastSyncedPlayerId = activeId;
					} else {
						// Sessão existente, mas este participante não existe mais nela: volta ao modo sem autenticação sem vazar cartela anterior
						lastSyncedPlayerId = null;
						lastSyncedBoardSignature = '';
						authSelectedCardIds = [];
						authMarkedCardIds = [];
						authPrematureMarkedCardIds = [];
						persistConnectedParticipant(cleanSessionId, null);
						hydrateGuestBoardFromCache(nextSnap.cards);
					}
				} else {
					lastSyncedPlayerId = null;
					lastSyncedBoardSignature = '';
					authSelectedCardIds = [];
					authMarkedCardIds = [];
					authPrematureMarkedCardIds = [];
				}
				refreshPreviousSessionsHistory();
			},
			() => {
				if (!forceLocalMode) {
					forceLocalMode = true;
					connectDatabase(cleanSessionId);
				}
			}
		);
	}

	async function validateSessionOnBlur({notifyIfMissing = true} = {}) {
		const cleanSessionId = (sessionId || DEFAULT_SESSION_ID).trim() || DEFAULT_SESSION_ID;
		if (sessionId !== cleanSessionId) {
			sessionId = cleanSessionId;
		}

		const seq = ++sessionValidationSeq;
		sessionValidationStatus = 'checking';

		const useLocal = forceLocalMode || !isFirebaseConfigured;
		const validatorDb = createBingoDatabase({
			sessionId: cleanSessionId,
			useLocalFallback: useLocal
		});

		let exists = false;
		try {
			const result = await validatorDb.checkSessionExists();
			exists = Boolean(result?.exists);
		} catch {
			exists = false;
		}

		if (seq !== sessionValidationSeq) return exists;

		if (cleanSessionId !== activeSessionId || !dbInstance) {
			connectDatabase(cleanSessionId);
		} else {
			// Re-sincroniza snapshot atual para refletir eventual criação/remoção externa na mesma sessão
			try {
				const latestSnap = await dbInstance.getSessionSnapshot();
				if (seq !== sessionValidationSeq) return exists;
				snapshot = latestSnap;
				exists = Boolean(latestSnap.initialized);
			} catch {
				// Mantém o resultado de checkSessionExists
			}
		}

		if (exists) {
			sessionValidationStatus = 'exists';
			sessionValidationMsg = '';
		} else {
			sessionValidationStatus = 'missing';
			sessionValidationMsg = buildMissingSessionErrorMsg(
				cleanSessionId,
				'a cartela em cache ou itens do banco de dados'
			);
			connectedParticipant = null;
			authSelectedCardIds = [];
			authMarkedCardIds = [];
			authPrematureMarkedCardIds = [];
			showIdentityDialog = false;
			hydrateGuestBoardFromCache(snapshot.cards);
			if (notifyIfMissing) {
				showFeedback(sessionValidationMsg, 'error');
			}
		}

		return exists;
	}

	async function refreshPreviousSessionsHistory() {
		if (!dbInstance) return;
		loadingHistory = true;
		try {
			const localHistory = await dbInstance.getPreviousSessionsHistory({
				excludeSessionId: null,
				onlyFinished: false
			});
			previousSessions = localHistory;
		} catch {
			// Ignora falha
		} finally {
			loadingHistory = false;
		}
	}

	onMount(() => {
		hydrateGuestBoardFromCache(BINGO_CARDS_SEED);
		connectDatabase(sessionId);
		validateSessionOnBlur({notifyIfMissing: false});
		return () => {
			if (unsubscribeSnapshot) unsubscribeSnapshot();
		};
	});

	function getEffectiveSessionParticipants() {
		if (!connectedParticipant) return snapshot.results;
		const alreadyInResults = snapshot.results.some(
			(r) =>
				(connectedParticipant.playerId && r.playerId === connectedParticipant.playerId) ||
				(connectedParticipant.teamId && r.teamId === connectedParticipant.teamId) ||
				(connectedParticipant.playerName &&
					r.playerName &&
					r.playerName.trim().toLowerCase() ===
					connectedParticipant.playerName.trim().toLowerCase())
		);
		return alreadyInResults ? snapshot.results : [...snapshot.results, connectedParticipant];
	}

	async function validateSelectedTeamOnClientAndServer(teamIdToCheck = selectedTeamId) {
		if (dialogMode !== 'register' || isAvulsoToggleRight) return {valid: true};

		const chosenTeam = REGISTERED_TOURNAMENT_TEAMS.find((t) => t.id === teamIdToCheck) ?? null;
		const effectiveParticipants = getEffectiveSessionParticipants();

		const clientCheck = validateTournamentTeamAvailability(
			{
				selectedTeamId: teamIdToCheck,
				participantName: chosenTeam?.name ?? '',
				team: chosenTeam
			},
			effectiveParticipants
		);

		if (!clientCheck.valid) {
			teamRegistrationError = clientCheck.error ?? TEAM_ALREADY_REGISTERED_ERROR_MESSAGE;
		}

		try {
			const response = await fetch('/api/bingo/participant', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					action: 'validate_team',
					sessionId: snapshot.sessionId,
					selectedTeamId: teamIdToCheck,
					participantName: chosenTeam?.name ?? '',
					selectedTeam: chosenTeam ? {...chosenTeam} : null,
					existingParticipants: effectiveParticipants
				})
			});
			const payload = await response.json();
			if ((!response.ok || !payload.ok) && selectedTeamId === teamIdToCheck) {
				teamRegistrationError = payload?.error ?? TEAM_ALREADY_REGISTERED_ERROR_MESSAGE;
				return {valid: false, error: teamRegistrationError};
			}
		} catch {
			// Mantém o resultado da validação client-side caso o servidor não responda
		}

		return {valid: clientCheck.valid, error: teamRegistrationError || null};
	}

	function handleToggleParticipationType() {
		if (
			connectedParticipant &&
			nameIsLockedBySession &&
			dialogMode === 'register'
		) {
			showFeedback(
				'O tipo e o nome de participação tornam-se imutáveis após a sessão receber o estado "live".',
				'error'
			);
			return;
		}
		isAvulsoToggleRight = !isAvulsoToggleRight;
		dialogServerError = '';
		teamRegistrationError = '';
		showNewIndividualNameField = false;
		newCustomParticipantName = '';
		newIndividualNameError = '';
	}

	function openIdentityModal(mode = 'register') {
		if (isSessionUnavailable) {
			showFeedback(
				buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a identificação ou itens do banco de dados'
				),
				'error'
			);
			return;
		}
		dialogMode = mode;
		dialogServerError = '';
		teamRegistrationError = '';
		showNewIndividualNameField = false;
		newCustomParticipantName = '';
		newIndividualNameError = '';
		showIdentityDialog = true;

		if (mode === 'register' && connectedParticipant && !isAvulsoToggleRight) {
			validateSelectedTeamOnClientAndServer(selectedTeamId);
		}
	}

	function handleConfirmButtonMouseOver() {
		if (dialogMode !== 'register' || !isAvulsoToggleRight) return;
		if (existingRegisteredIndividualMatch) {
			showNewIndividualNameField = true;
		}
	}

	async function handleSubmitIdentityDialog(event) {
		event?.preventDefault();
		if (!dbInstance) return;

		if (isSessionUnavailable) {
			dialogServerError = buildMissingSessionErrorMsg(
				normalizedSessionInput,
				'a cartela em cache ou itens do banco de dados'
			);
			showFeedback(dialogServerError, 'error');
			return;
		}

		dialogServerError = '';
		teamRegistrationError = '';
		newIndividualNameError = '';

		const targetType = isAvulsoToggleRight
			? PARTICIPANT_TYPE.INDIVIDUAL
			: PARTICIPANT_TYPE.TEAM;
		const chosenTeam = REGISTERED_TOURNAMENT_TEAMS.find((t) => t.id === selectedTeamId);
		const oldIndividualName = customParticipantName.trim();
		const effectiveParticipants = getEffectiveSessionParticipants();

		const cleanPasswd = passwdInput.trim();
		const existingExactSameIndividual =
			targetType === PARTICIPANT_TYPE.INDIVIDUAL ? existingRegisteredIndividualMatch : null;

		const isRenamingExistingIndividual = Boolean(
			dialogMode === 'register' &&
			targetType === PARTICIPANT_TYPE.INDIVIDUAL &&
			existingExactSameIndividual
		);

		if (isRenamingExistingIndividual && !showNewIndividualNameField) {
			showNewIndividualNameField = true;
			newIndividualNameError =
				'Este participante avulso já está cadastrado. Informe seu novo nome no campo ao lado.';
			return;
		}

		const newIndividualName = newCustomParticipantName.trim();
		let indivDiffResult = null;

		if (isRenamingExistingIndividual) {
			if (!newIndividualName) {
				newIndividualNameError = 'Informe seu novo nome de participação avulsa no campo ao lado.';
				return;
			}
			indivDiffResult = chkIndivEntryDiff(oldIndividualName, newIndividualName);
			if (
				newIndividualName.toLowerCase() === oldIndividualName.toLowerCase() ||
				!isValidIndivEntryDiff(indivDiffResult)
			) {
				newIndividualNameError =
					'Erro: o novo nome deve ser diferente do seu nome atual (chkIndivEntryDiff deve retornar ["id", "name"]).';
				return;
			}
		}

		const candidateName =
			targetType === PARTICIPANT_TYPE.TEAM
				? (chosenTeam?.name ?? '')
				: isRenamingExistingIndividual
					? newIndividualName
					: oldIndividualName;

		if (dialogMode === 'register') {
			// Validação client-side prévia (Requisito F + validação de equipe já registrada / mesmo usuário conectado)
			const preCheck = validateParticipantRegistration({
				participantType: targetType,
				participantName: candidateName,
				selectedTeamId: targetType === PARTICIPANT_TYPE.TEAM ? selectedTeamId : '',
				selectedTeam: targetType === PARTICIPANT_TYPE.TEAM && chosenTeam ? {...chosenTeam} : null,
				passwd: cleanPasswd,
				sessionStatus: currentSessionStatus,
				existingParticipants: effectiveParticipants,
				excludePlayerId: existingExactSameIndividual?.playerId ?? null
			});

			if (!preCheck.valid) {
				if (targetType === PARTICIPANT_TYPE.TEAM && preCheck.field === 'selectedTeamId') {
					teamRegistrationError = preCheck.error ?? TEAM_ALREADY_REGISTERED_ERROR_MESSAGE;
					// Também dispara a validação no servidor para garantir consistência client + server
					await validateSelectedTeamOnClientAndServer(selectedTeamId);
					return;
				}
				if (isRenamingExistingIndividual && preCheck.field === 'participantName') {
					newIndividualNameError = preCheck.error ?? ORIGINALITY_ERROR_MESSAGE;
					return;
				}
				dialogServerError = preCheck.error ?? ORIGINALITY_ERROR_MESSAGE;
				return;
			}
		}

		if (cleanPasswd.length < 4) {
			dialogServerError = 'Sua senha deve possuir pelo menos 4 caracteres.';
			return;
		}

		dialogSubmitting = true;
		try {
			// Envia ao backend para criptografia AES-256-GCM + scrypt e validação server-side (Requisitos E e F)
			const existingMatch = isRenamingExistingIndividual
				? existingExactSameIndividual
				: snapshot.results.find(
					(r) =>
						(targetType === PARTICIPANT_TYPE.TEAM &&
							selectedTeamId &&
							(r.teamId === selectedTeamId ||
								r.playerId === selectedTeamId ||
								r.playerId === `team_${selectedTeamId}`)) ||
						(r.playerName &&
							r.playerName.trim().toLowerCase() === candidateName.trim().toLowerCase())
				);

			const isSameAsConnected = Boolean(
				connectedParticipant &&
				((existingMatch && existingMatch.playerId === connectedParticipant.playerId) ||
					(targetType === PARTICIPANT_TYPE.TEAM &&
						connectedParticipant.teamId &&
						connectedParticipant.teamId === selectedTeamId) ||
					(connectedParticipant.playerName &&
						connectedParticipant.playerName.trim().toLowerCase() ===
						candidateName.trim().toLowerCase()))
			);
			const isSwitchingToAnotherParticipant = Boolean(
				connectedParticipant && !isSameAsConnected
			);

			const existingMatchBoard =
				Array.isArray(existingMatch?.selectedCardIds) &&
					existingMatch.selectedCardIds.length === PLAYER_BOARD_SIZE
					? existingMatch.selectedCardIds
					: Array.isArray(existingMatch?.cardStates)
						? extractBoardSelectionFromStates(existingMatch.cardStates).selectedCardIds
						: [];

			const isTransferringFromUnauth = Boolean(
				dialogMode === 'register' && !connectedParticipant
			);

			const isGuestCacheCompleteAndValid =
				guestSelectedCardIds.length === PLAYER_BOARD_SIZE &&
				validateCardSelection(guestSelectedCardIds, snapshot.cards).valid;

			// Regra de transferência: nem marcações nem seleção de cards são transferidos de uma sessão
			// autenticada para outra; APENAS do cache sem autenticação para uma sessão autenticada.
			const initialBoardForTarget =
				existingMatchBoard.length === PLAYER_BOARD_SIZE
					? existingMatchBoard
					: isTransferringFromUnauth && isGuestCacheCompleteAndValid
						? [...guestSelectedCardIds]
						: generateValidCardSelection(PLAYER_BOARD_SIZE, snapshot.cards);

			const initialMarkedForTarget = Array.isArray(existingMatch?.markedCardIds)
				? [...existingMatch.markedCardIds]
				: isTransferringFromUnauth && !isSessionFinished
					? guestMarkedCardIds.filter((id) => initialBoardForTarget.includes(id))
					: [];

			const initialPrematureForTarget = Array.isArray(existingMatch?.prematureMarkedCardIds)
				? [...existingMatch.prematureMarkedCardIds]
				: isTransferringFromUnauth && !isSessionFinished
					? reconcilePrematureMarkedCardIds({
						selectedCardIds: initialBoardForTarget,
						prevMarkedCardIds: initialMarkedForTarget,
						prevPrematureMarkedCardIds: guestPrematureMarkedCardIds,
						nextMarkedCardIds: initialMarkedForTarget,
						occurringEventIds: snapshot.session?.occurringEventIds ?? []
					})
					: [];

			const response = await fetch('/api/bingo/participant', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					action: dialogMode === 'reaccess' ? 'reaccess' : 'register',
					sessionId: snapshot.sessionId,
					sessionInitialized: snapshot.initialized,
					sessionStatus: currentSessionStatus,
					occurringEventIds: snapshot.session?.occurringEventIds ?? [],
					dbInitializedAtMs: snapshot.session?.dbInitializedAtMs ?? null,
					thresholdDistanceMeters: snapshot.session?.thresholdDistanceMeters ?? 1550,
					playerId:
						dialogMode === 'reaccess'
							? (existingMatch?.playerId ?? null)
							: (existingExactSameIndividual?.playerId ?? null),
					previousPlayerId: isRenamingExistingIndividual
						? (existingExactSameIndividual?.playerId ?? null)
						: null,
					oldParticipantName: isRenamingExistingIndividual ? oldIndividualName : null,
					newParticipantName: isRenamingExistingIndividual ? newIndividualName : null,
					participantType: targetType,
					participantName: candidateName,
					selectedTeamId: targetType === PARTICIPANT_TYPE.TEAM ? selectedTeamId : null,
					selectedTeam:
						targetType === PARTICIPANT_TYPE.TEAM && chosenTeam ? {...chosenTeam} : null,
					passwd: cleanPasswd,
					selectedCardIds: initialBoardForTarget,
					markedCardIds: initialMarkedForTarget,
					prematureMarkedCardIds: initialPrematureForTarget,
					existingParticipants: effectiveParticipants,
					storedCredentials:
						dialogMode === 'reaccess' ? (existingMatch?.credentials ?? null) : null
				})
			});

			const payload = await response.json();
			if (!response.ok || !payload.ok) {
				if (
					dialogMode === 'register' &&
					targetType === PARTICIPANT_TYPE.TEAM &&
					(payload?.field === 'selectedTeamId' || payload?.code === 'TEAM_ALREADY_REGISTERED')
				) {
					teamRegistrationError = payload?.error || TEAM_ALREADY_REGISTERED_ERROR_MESSAGE;
				} else if (
					isRenamingExistingIndividual &&
					(payload?.field === 'newParticipantName' ||
						payload?.field === 'participantName' ||
						payload?.code === 'INVALID_INDIV_ENTRY_DIFF')
				) {
					newIndividualNameError = payload?.error || ORIGINALITY_ERROR_MESSAGE;
				} else {
					dialogServerError = payload?.error || ORIGINALITY_ERROR_MESSAGE;
				}
				return;
			}

			const targetExistingRecord =
				snapshot.results.find((r) => r.playerId === payload.playerId) ??
				(isRenamingExistingIndividual
					? snapshot.results.find(
						(r) => r.playerId === existingExactSameIndividual?.playerId
					)
					: null);
			const targetExistingBoard =
				Array.isArray(targetExistingRecord?.selectedCardIds) &&
					targetExistingRecord.selectedCardIds.length === PLAYER_BOARD_SIZE
					? targetExistingRecord.selectedCardIds
					: Array.isArray(targetExistingRecord?.cardStates)
						? extractBoardSelectionFromStates(targetExistingRecord.cardStates).selectedCardIds
						: [];

			const resolvedBoardIds =
				targetExistingBoard.length === PLAYER_BOARD_SIZE
					? [...targetExistingBoard]
					: Array.isArray(payload.boardView?.selectedCardIds) &&
						payload.boardView.selectedCardIds.length === PLAYER_BOARD_SIZE
						? [...payload.boardView.selectedCardIds]
						: Array.isArray(payload.result?.selectedCardIds) &&
							payload.result.selectedCardIds.length === PLAYER_BOARD_SIZE
							? [...payload.result.selectedCardIds]
							: [...initialBoardForTarget];

			const resolvedMarkedIds = Array.isArray(targetExistingRecord?.markedCardIds)
				? [...targetExistingRecord.markedCardIds]
				: Array.isArray(payload.boardView?.markedCardIds)
					? [...payload.boardView.markedCardIds]
					: Array.isArray(payload.result?.markedCardIds)
						? [...payload.result.markedCardIds]
						: [...initialMarkedForTarget];

			const resolvedPrematureIds = Array.isArray(targetExistingRecord?.prematureMarkedCardIds)
				? [...targetExistingRecord.prematureMarkedCardIds]
				: Array.isArray(payload.boardView?.prematureMarkedCardIds)
					? [...payload.boardView.prematureMarkedCardIds]
					: Array.isArray(payload.result?.prematureMarkedCardIds)
						? [...payload.result.prematureMarkedCardIds]
						: [...initialPrematureForTarget];

			// Atualiza o participante conectado e a cartela autenticada da sessão ANTES de emitir no dbInstance
			lastSyncedPlayerId = payload.playerId;
			lastSyncedBoardSignature = resolvedBoardIds.join(',');
			authSelectedCardIds = [...resolvedBoardIds];
			authMarkedCardIds = [...resolvedMarkedIds];
			authPrematureMarkedCardIds = [...resolvedPrematureIds];

			persistConnectedParticipant(snapshot.sessionId, {
				playerId: payload.playerId,
				playerName: payload.playerName,
				participantType: payload.participantType,
				teamId: payload.teamId,
				authToken: payload.authToken,
				credentials:
					payload.credentials ??
					targetExistingRecord?.credentials ??
					existingMatch?.credentials ??
					null
			});

			// Sincroniza com a instância local/Firestore do cliente
			// Para alteração de participante avulso existente (CHECKPOINT 4.3), só efetiva no banco
			// se chkIndivEntryDiff(oldIndivName, newIndivName) retornar exclusivamente ['id', 'name'].
			if (isRenamingExistingIndividual) {
				const verifiedDiff = chkIndivEntryDiff(oldIndividualName, newIndividualName);
				if (isValidIndivEntryDiff(verifiedDiff)) {
					const oldPlayerIdInDb = snapshot.results.some(
						(r) => r.playerId === existingExactSameIndividual?.playerId
					)
						? existingExactSameIndividual.playerId
						: null;

					if (oldPlayerIdInDb) {
						await dbInstance.updatePlayerName({
							playerId: oldPlayerIdInDb,
							newPlayerId: payload.playerId,
							playerName: payload.playerName,
							participantType: PARTICIPANT_TYPE.INDIVIDUAL,
							teamId: null,
							credentials:
								payload.credentials ??
								targetExistingRecord?.credentials ??
								existingMatch?.credentials ??
								null
						});
					} else {
						await dbInstance.initPlayer({
							playerId: payload.playerId,
							playerName: payload.playerName,
							selectedCardIds: resolvedBoardIds,
							participantType: payload.participantType,
							teamId: payload.teamId,
							markedCardIds: resolvedMarkedIds,
							prematureMarkedCardIds: resolvedPrematureIds,
							tiebreakerBoardMarkings:
								targetExistingRecord?.tiebreakerBoardMarkings ??
								payload.result?.tiebreakerBoardMarkings,
							credentials:
								payload.credentials ??
								targetExistingRecord?.credentials ??
								existingMatch?.credentials ??
								null,
							enforceOriginality: false
						});
					}
				}
			} else if (dialogMode === 'register' || !targetExistingRecord) {
				await dbInstance.initPlayer({
					playerId: payload.playerId,
					playerName: payload.playerName,
					selectedCardIds: resolvedBoardIds,
					participantType: payload.participantType,
					teamId: payload.teamId,
					markedCardIds: resolvedMarkedIds,
					prematureMarkedCardIds: resolvedPrematureIds,
					tiebreakerBoardMarkings:
						targetExistingRecord?.tiebreakerBoardMarkings ??
						payload.result?.tiebreakerBoardMarkings,
					credentials:
						payload.credentials ??
						targetExistingRecord?.credentials ??
						existingMatch?.credentials ??
						null,
					enforceOriginality: false
				});
			}

			// Consome e limpa o cache sem autenticação após transferi-lo para a sessão autenticada,
			// impedindo vazamento para outras sessões futuras.
			const transferredCachedBoard = isTransferringFromUnauth && existingMatchBoard.length !== PLAYER_BOARD_SIZE;
			if (transferredCachedBoard) {
				clearGuestBoardCache(snapshot.cards);
			}

			if (isRenamingExistingIndividual) {
				customParticipantName = payload.playerName;
				newCustomParticipantName = '';
				showNewIndividualNameField = false;
			}

			showIdentityDialog = false;
			passwdInput = '';
			showFeedback(
				dialogMode === 'reaccess'
					? `Cartela de '${payload.playerName}' reaberta com sucesso via autenticação criptografada!`
					: transferredCachedBoard
						? `Participante '${payload.playerName}' autenticado e cartela em cache transferida para a sessão '${snapshot.sessionId}'!`
						: `Participante '${payload.playerName}' registrado e autenticado com sucesso e segurança!`,
				'success'
			);
		} catch (err) {
			dialogServerError = err?.message || 'Falha ao comunicar com o servidor de autenticação.';
		} finally {
			dialogSubmitting = false;
		}
	}

	async function syncDraftBoardToDatabaseIfComplete(
		cardsToSync = authSelectedCardIds,
		marksToSync = authMarkedCardIds
	) {
		if (isSessionUnavailable || !dbInstance || !connectedParticipant || nameIsLockedBySession) return;
		if (!Array.isArray(cardsToSync) || cardsToSync.length !== PLAYER_BOARD_SIZE) return;
		const validation = validateCardSelection(cardsToSync, snapshot.cards);
		if (!validation.valid) return;

		const sortedCards = [...cardsToSync].sort((a, b) => a - b);
		const sortedMarks = Array.from(
			new Set((marksToSync ?? []).filter((id) => sortedCards.includes(id)))
		).sort((a, b) => a - b);

		lastSyncedPlayerId = connectedParticipant.playerId;
		lastSyncedBoardSignature = sortedCards.join(',');

		try {
			await dbInstance.initPlayer({
				playerId: connectedParticipant.playerId,
				playerName: connectedParticipant.playerName,
				selectedCardIds: sortedCards,
				participantType: connectedParticipant.participantType,
				teamId: connectedParticipant.teamId,
				markedCardIds: sortedMarks,
				credentials:
					connectedParticipant.credentials ?? currentPlayerRecord?.credentials ?? null,
				enforceOriginality: false
			});

			fetch('/api/bingo/participant', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					action: 'update_board',
					sessionId: snapshot.sessionId,
					sessionInitialized: snapshot.initialized,
					sessionStatus: currentSessionStatus,
					occurringEventIds: snapshot.session?.occurringEventIds ?? [],
					dbInitializedAtMs: snapshot.session?.dbInitializedAtMs ?? null,
					playerId: connectedParticipant.playerId,
					authToken: connectedParticipant.authToken,
					selectedCardIds: sortedCards,
					existingParticipants: snapshot.results
				})
			}).catch(() => { });
		} catch {
			// Mantém o estado local caso a persistência automática falhe
		}
	}

	function handleToggleDraftCard(cardId) {
		if (isSessionUnavailable) {
			showFeedback(
				buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a cartela em cache ou itens do banco de dados'
				),
				'error'
			);
			return;
		}

		if (isViewingAuthenticatedBoard && nameIsLockedBySession) {
			showFeedback(
				'A seleção das 10 cartas da cartela não pode ser alterada após a a disputa do bingo ser iniciada. Clique nas cartas da sua cartela para marcá-las!',
				'info'
			);
			return;
		}

		const currentList = isViewingAuthenticatedBoard ? authSelectedCardIds : guestSelectedCardIds;
		const nextSet = new Set(currentList);
		let wasRemoved = false;
		if (nextSet.has(cardId)) {
			nextSet.delete(cardId);
			wasRemoved = true;
		} else {
			if (nextSet.size >= PLAYER_BOARD_SIZE) {
				showFeedback(
					`Sua cartela já possui ${PLAYER_BOARD_SIZE} cartas escolhidas. Desmarque uma carta antes de escolher outra.`,
					'info'
				);
				return;
			}
			nextSet.add(cardId);
		}

		const nextSelected = Array.from(nextSet).sort((a, b) => a - b);

		if (!isViewingAuthenticatedBoard) {
			guestSelectedCardIds = nextSelected;
			const nextMarked = wasRemoved
				? guestMarkedCardIds.filter((id) => id !== cardId)
				: guestMarkedCardIds;
			const nextPremature = wasRemoved
				? guestPrematureMarkedCardIds.filter((id) => id !== cardId)
				: guestPrematureMarkedCardIds;
			guestMarkedCardIds = nextMarked;
			guestPrematureMarkedCardIds = nextPremature;
			hasGuestCacheDraft = true;
			saveGuestBoardCache(nextSelected, nextMarked, nextPremature);
			return;
		}

		authSelectedCardIds = nextSelected;

		if (wasRemoved && authMarkedCardIds.includes(cardId)) {
			const nextMarked = authMarkedCardIds.filter((id) => id !== cardId);
			const nextPremature = authPrematureMarkedCardIds.filter((id) => id !== cardId);
			authMarkedCardIds = nextMarked;
			authPrematureMarkedCardIds = nextPremature;
			if (dbInstance && connectedParticipant && currentPlayerRecord) {
				dbInstance
					.updatePlayerMarkedCards({
						playerId: connectedParticipant.playerId,
						markedCardIds: nextMarked
					})
					.catch(() => { });
			}
		}

		if (nextSelected.length === PLAYER_BOARD_SIZE && connectedParticipant) {
			syncDraftBoardToDatabaseIfComplete(nextSelected, authMarkedCardIds);
		}
	}

	function handleRandomizeDraftBoard() {
		if (isSessionUnavailable) {
			showFeedback(
				buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a cartela em cache ou itens do banco de dados'
				),
				'error'
			);
			return;
		}
		if (isViewingAuthenticatedBoard && nameIsLockedBySession) return;

		const nextSelected = generateValidCardSelection(PLAYER_BOARD_SIZE, snapshot.cards);
		if (!isViewingAuthenticatedBoard) {
			const nextMarked = guestMarkedCardIds.filter((id) => nextSelected.includes(id));
			const nextPremature = guestPrematureMarkedCardIds.filter((id) => nextMarked.includes(id));
			guestSelectedCardIds = nextSelected;
			guestMarkedCardIds = nextMarked;
			guestPrematureMarkedCardIds = nextPremature;
			hasGuestCacheDraft = true;
			saveGuestBoardCache(nextSelected, nextMarked, nextPremature);
			return;
		}

		const nextMarked = authMarkedCardIds.filter((id) => nextSelected.includes(id));
		const nextPremature = authPrematureMarkedCardIds.filter((id) => nextMarked.includes(id));
		authSelectedCardIds = nextSelected;
		authMarkedCardIds = nextMarked;
		authPrematureMarkedCardIds = nextPremature;
		syncDraftBoardToDatabaseIfComplete(nextSelected, nextMarked);
	}

	async function handleSaveMountedBoard() {
		if (!dbInstance) return;
		if (isSessionUnavailable) {
			showFeedback(
				buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a cartela em cache ou itens do banco de dados'
				),
				'error'
			);
			return;
		}
		if (!connectedParticipant) {
			openIdentityModal('register');
			return;
		}
		if (nameIsLockedBySession) {
			showFeedback(
				'A montagem da cartela está bloqueada pois a sessão já recebeu o estado "live".',
				'error'
			);
			return;
		}
		if (authSelectedCardIds.length !== PLAYER_BOARD_SIZE || !draftSelectionValidation.valid) {
			showFeedback('Selecione exatamente 10 cartas sem conflitos de exclusão mútua.', 'error');
			return;
		}

		busyAction = 'save_board';
		try {
			const sortedCards = [...authSelectedCardIds].sort((a, b) => a - b);
			const sortedMarks = authMarkedCardIds.filter((id) => sortedCards.includes(id));
			lastSyncedPlayerId = connectedParticipant.playerId;
			lastSyncedBoardSignature = sortedCards.join(',');

			await fetch('/api/bingo/participant', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					action: 'update_board',
					sessionId: snapshot.sessionId,
					sessionInitialized: snapshot.initialized,
					sessionStatus: currentSessionStatus,
					occurringEventIds: snapshot.session?.occurringEventIds ?? [],
					dbInitializedAtMs: snapshot.session?.dbInitializedAtMs ?? null,
					playerId: connectedParticipant.playerId,
					authToken: connectedParticipant.authToken,
					selectedCardIds: sortedCards,
					existingParticipants: snapshot.results
				})
			});

			await dbInstance.initPlayer({
				playerId: connectedParticipant.playerId,
				playerName: connectedParticipant.playerName,
				selectedCardIds: sortedCards,
				participantType: connectedParticipant.participantType,
				teamId: connectedParticipant.teamId,
				markedCardIds: sortedMarks,
				credentials:
					connectedParticipant.credentials ?? currentPlayerRecord?.credentials ?? null,
				enforceOriginality: false
			});

			showFeedback(
				`Cartela de 10 cartas salva com sucesso para '${connectedParticipant.playerName}'!`,
				'success'
			);
		} catch (err) {
			showFeedback(`Erro ao salvar cartela: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleToggleManualMark(cardId) {
		if (!dbInstance) return;
		if (isSessionUnavailable) {
			showFeedback(
				buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a cartela em cache ou itens do banco de dados'
				),
				'error'
			);
			return;
		}
		if (isSessionFinished) {
			showFeedback(
				'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").',
				'error'
			);
			return;
		}

		const occurringNow = snapshot.session?.occurringEventIds ?? [];
		const hasCardOccurredNow = occurringNow.includes(cardId);

		if (!isViewingAuthenticatedBoard) {
			const wasMarked = guestMarkedCardIds.includes(cardId);
			const wasPremature = guestPrematureMarkedCardIds.includes(cardId);
			const nextMarkedSet = new Set(guestMarkedCardIds);
			if (wasMarked) {
				nextMarkedSet.delete(cardId);
			} else {
				nextMarkedSet.add(cardId);
			}
			const nextMarked = Array.from(nextMarkedSet).sort((a, b) => a - b);
			const nextPremature = reconcilePrematureMarkedCardIds({
				selectedCardIds: guestSelectedCardIds,
				prevMarkedCardIds: guestMarkedCardIds,
				prevPrematureMarkedCardIds: guestPrematureMarkedCardIds,
				nextMarkedCardIds: nextMarked,
				occurringEventIds: occurringNow
			});
			guestMarkedCardIds = nextMarked;
			guestPrematureMarkedCardIds = nextPremature;
			hasGuestCacheDraft = true;
			saveGuestBoardCache(guestSelectedCardIds, nextMarked, nextPremature);

			if (!wasMarked && !hasCardOccurredNow) {
				showFeedback(
					`📌 Marcação precoce registrada no card #${cardId} (sem efeito na pontuação, pois o evento ainda não ocorreu). Caso ele ocorra depois, desmarque e marque novamente para validá-lo.`,
					'info'
				);
			} else if (wasMarked && wasPremature && hasCardOccurredNow) {
				showFeedback(
					`↺ Marcação precoce sem efeito removida do card #${cardId}. Como o evento já ocorreu, marque-o novamente agora para validar o acerto!`,
					'info'
				);
			}
			return;
		}

		const statusBeforeMark = currentSessionStatus;
		const occurringBeforeMark = [...occurringNow];
		const participantsBeforeMark = (snapshot.results ?? []).map((r) => ({
			...r,
			markedCardIds: Array.isArray(r.markedCardIds) ? [...r.markedCardIds] : [],
			prematureMarkedCardIds: Array.isArray(r.prematureMarkedCardIds)
				? [...r.prematureMarkedCardIds]
				: undefined,
			tiebreakerBoardMarkings: Array.isArray(r.tiebreakerBoardMarkings)
				? [...r.tiebreakerBoardMarkings]
				: undefined
		}));

		const prevMarked = [...authMarkedCardIds];
		const prevPremature = [...authPrematureMarkedCardIds];
		const wasMarkedBefore = authMarkedCardIds.includes(cardId);
		const wasPrematureBefore =
			authPrematureMarkedCardIds.includes(cardId) ||
			(Array.isArray(currentPlayerRecord?.prematureMarkedCardIds) &&
				currentPlayerRecord.prematureMarkedCardIds.includes(cardId));
		const nextMarkedSet = new Set(authMarkedCardIds);
		if (wasMarkedBefore) {
			nextMarkedSet.delete(cardId);
		} else {
			nextMarkedSet.add(cardId);
		}
		const nextMarked = Array.from(nextMarkedSet).sort((a, b) => a - b);
		const optimisticPremature = reconcilePrematureMarkedCardIds({
			selectedCardIds: authSelectedCardIds,
			prevMarkedCardIds: prevMarked,
			prevPrematureMarkedCardIds:
				Array.isArray(currentPlayerRecord?.prematureMarkedCardIds)
					? currentPlayerRecord.prematureMarkedCardIds
					: prevPremature,
			prevCardStates: currentPlayerRecord?.cardStates,
			nextMarkedCardIds: nextMarked,
			occurringEventIds: occurringBeforeMark
		});
		authMarkedCardIds = nextMarked;
		authPrematureMarkedCardIds = optimisticPremature;

		busyAction = `mark_${cardId}`;
		try {
			if (!currentPlayerRecord) {
				if (
					authSelectedCardIds.length === PLAYER_BOARD_SIZE &&
					draftSelectionValidation.valid
				) {
					await syncDraftBoardToDatabaseIfComplete(authSelectedCardIds, nextMarked);
				}
				return;
			}

			const updated = await dbInstance.updatePlayerMarkedCards({
				playerId: connectedParticipant.playerId,
				markedCardIds: nextMarked
			});
			if (Array.isArray(updated?.prematureMarkedCardIds)) {
				authPrematureMarkedCardIds = [...updated.prematureMarkedCardIds];
			}

			if (dbInstance.useLocalFallback) {
				fetch('/api/bingo/participant', {
					method: 'POST',
					headers: {'Content-Type': 'application/json'},
					body: JSON.stringify({
						action: 'mark_cards',
						sessionId: snapshot.sessionId,
						sessionInitialized: snapshot.initialized,
						sessionStatus: statusBeforeMark,
						dbInitializedAtMs: snapshot.session?.dbInitializedAtMs ?? null,
						occurringEventIds: occurringBeforeMark,
						playerId: connectedParticipant.playerId,
						authToken: connectedParticipant.authToken,
						markedCardIds: nextMarked,
						existingParticipants: participantsBeforeMark
					})
				}).catch(() => { });
			}

			if (updated?.bingoClaimed) {
				showFeedback(
					`🏆 BINGO! Você marcou o último acerto da cartela (${PLAYER_BOARD_SIZE}/${PLAYER_BOARD_SIZE}) e encerrou a sessão!`,
					'success'
				);
			} else if (!wasMarkedBefore && !hasCardOccurredNow) {
				showFeedback(
					`📌 Marcação precoce registrada no card #${cardId} (sem efeito na pontuação, pois o evento ainda não ocorreu). Caso ele ocorra depois, desmarque e marque novamente para validá-lo.`,
					'info'
				);
			} else if (wasMarkedBefore && wasPrematureBefore && hasCardOccurredNow) {
				showFeedback(
					`↺ Marcação precoce sem efeito removida do card #${cardId}. Como o evento já ocorreu na sessão, marque-o novamente agora para validar o acerto!`,
					'info'
				);
			}
		} catch (err) {
			authMarkedCardIds = prevMarked;
			authPrematureMarkedCardIds = prevPremature;
			showFeedback(`Erro ao atualizar marcação da carta #${cardId}: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleSeedPreviousSessionsDemo() {
		if (isSessionUnavailable) {
			showFeedback(
				buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'itens do banco de dados'
				),
				'error'
			);
			return;
		}
		busyAction = 'seed_history';
		try {
			const demoSessions = [
				{
					id: 'torneio_2025_etapa1',
					threshold: 1500,
					occurring: [0, 2, 5, 6, 8, 9, 11, 13, 15, 16, 17, 19],
					players: [
						{
							playerId: 'rolls_rato',
							playerName: 'Rolls-Rato',
							participantType: PARTICIPANT_TYPE.TEAM,
							teamId: 'rolls_rato',
							cards: [0, 2, 5, 6, 8, 9, 11, 13, 16, 19],
							marked: [0, 2, 5, 6, 8, 9, 11, 13, 16, 19],
							tiebreaker: [8200, 14500, 19300, 25100, 31400, 37800, 44200, 51900, 58600, 64100],
							claimOnLastCard: true
						},
						{
							playerId: 'tom_jerry',
							playerName: 'Tom e Jerry',
							participantType: PARTICIPANT_TYPE.TEAM,
							teamId: 'tom_jerry',
							cards: [1, 2, 5, 6, 8, 9, 12, 13, 15, 18],
							marked: [2, 5, 6, 8, 9, 13, 15],
							tiebreaker: [null, 9400, 16800, 22400, 29700, 36100, null, 43500, 49800, null]
						},
						{
							playerId: 'part_relampago_01',
							playerName: 'Piloto Solitário Relâmpago',
							participantType: PARTICIPANT_TYPE.INDIVIDUAL,
							teamId: null,
							cards: [0, 3, 5, 7, 8, 9, 11, 14, 16, 17],
							marked: [0, 5, 8, 9, 11, 16, 17],
							tiebreaker: [12400, null, 18900, null, 24100, 31500, 38200, null, 45600, 57300]
						}
					]
				},
				{
					id: 'torneio_2025_etapa2',
					threshold: 1550,
					occurring: [1, 3, 5, 7, 8, 10, 12, 14, 16, 18],
					players: [
						{
							playerId: 'ratmotion',
							playerName: 'Ratmotion',
							participantType: PARTICIPANT_TYPE.TEAM,
							teamId: 'ratmotion',
							cards: [1, 3, 5, 7, 8, 10, 12, 14, 16, 18],
							marked: [1, 3, 5, 7, 8, 10, 12, 14, 16, 18],
							claimOnLastCard: true
						},
						{
							playerId: 'grupo_simons',
							playerName: 'Grupo Simons',
							participantType: PARTICIPANT_TYPE.TEAM,
							teamId: 'grupo_simons',
							cards: [0, 3, 4, 7, 8, 9, 12, 14, 15, 19],
							marked: [3, 7, 8, 12, 14]
						}
					]
				}
			];

			for (const s of demoSessions) {
				const sDb = createBingoDatabase({
					sessionId: s.id,
					useLocalFallback: forceLocalMode || !isFirebaseConfigured
				});
				await sDb.init({
					thresholdDistanceMeters: s.threshold,
					overwrite: true,
					initialStatus: SESSION_STATUS.LOBBY
				});
				for (const p of s.players) {
					await sDb.initPlayer({
						playerId: p.playerId,
						playerName: p.playerName,
						selectedCardIds: p.cards,
						participantType: p.participantType,
						teamId: p.teamId,
						markedCardIds: []
					});
				}
				await sDb.startSession();
				for (const evId of s.occurring) {
					await sDb.recordOccurringEvent(evId);
				}
				const closingClaimants = [];
				for (const p of s.players) {
					const initialMarked =
						p.claimOnLastCard && p.marked.length > 0
							? p.marked.slice(0, -1)
							: p.marked;
					if (p.claimOnLastCard && p.marked.length > 0) {
						closingClaimants.push({
							playerId: p.playerId,
							lastCardId: p.marked[p.marked.length - 1]
						});
					}
					if (Array.isArray(p.tiebreaker)) {
						const initialSet = new Set(initialMarked);
						const initialTiebreaker = p.cards
							.slice()
							.sort((a, b) => a - b)
							.map((cId, idx) => (initialSet.has(cId) ? (p.tiebreaker[idx] ?? null) : null));
						await sDb.initPlayer({
							playerId: p.playerId,
							playerName: p.playerName,
							selectedCardIds: p.cards,
							participantType: p.participantType,
							teamId: p.teamId,
							markedCardIds: initialMarked,
							tiebreakerBoardMarkings: initialTiebreaker
						});
					} else {
						await sDb.updatePlayerMarkedCards({
							playerId: p.playerId,
							markedCardIds: initialMarked
						});
					}
				}
				for (const claimant of closingClaimants) {
					const check = await sDb.checkSessionExists();
					if (check.status !== SESSION_STATUS.FINISHED) {
						await sDb.togglePlayerCardMark({
							playerId: claimant.playerId,
							cardId: claimant.lastCardId
						});
					}
				}
				const finalCheck = await sDb.checkSessionExists();
				if (finalCheck.status !== SESSION_STATUS.FINISHED) {
					await sDb.finishSession();
				}
			}

			await refreshPreviousSessionsHistory();
			expandedHistorySessionId = 'torneio_2025_etapa1';
			showFeedback(
				'2 sessões anteriores de demonstração foram carregadas no histórico!',
				'success'
			);
		} catch (err) {
			showFeedback(`Erro ao gerar sessões históricas: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	function handleDisconnectParticipant() {
		lastSyncedPlayerId = null;
		lastSyncedBoardSignature = '';
		authSelectedCardIds = [];
		authMarkedCardIds = [];
		authPrematureMarkedCardIds = [];
		persistConnectedParticipant(snapshot.sessionId, null);
		hydrateGuestBoardFromCache(snapshot.cards);
		showFeedback('Você desconectou sua sessão local. Use "Reabrir cartela" com sua senha quando quiser voltar.', 'info');
	}
</script>

<div class="participant-shell">
	<!-- TOPBAR MULTI-SPA -->
	<header class="topbar">
		<div class="brand">
			<div class="brand-badge">🏎️ BINGO HOME</div>
			<div>
				<h1>Mousetrap Racing Bingo — Central do Participante</h1>
				<a href="/admin" class="btn btn-sm btn-outline" style="text-decoration: none;">
					⚙️ Painel Admin
				</a>
				<p class="subtitle">
					Experiência combinada para equipes inscritas e participantes avulsos em tempo real
				</p>
			</div>
		</div>

		<div class="topbar-controls">
			<div class="session-switcher-group">
				<label class="session-switcher {sessionValidationStatus === 'missing' ? 'session-missing' : ''}">
					<span>Sessão ativa:</span>
					<input type="text" bind:value={sessionId} onchange={()=> validateSessionOnBlur({ notifyIfMissing:
					true })}
					onblur={() => validateSessionOnBlur({ notifyIfMissing: true })}
					onkeydown={(e) => {
					if (e.key === 'Enter') e.currentTarget.blur();
					}}
					placeholder="default"
					aria-invalid={sessionValidationStatus === 'missing'}
					/>
				</label>
				{#if sessionValidationStatus === 'missing'}
				<span class="session-validation-tag missing" role="alert">
					✕ Sessão inexistente — edições bloqueadas
				</span>
				{:else if hasPendingSessionChange || sessionValidationStatus === 'checking'}
				<span class="session-validation-tag checking">
					⏳ Validando existência ao sair do campo...
				</span>
				{/if}
			</div>

			<div
				class="status-pill status-{isSessionUnavailable ? 'uninitialized' : (currentSessionStatus ?? 'uninitialized')}">
				{#if isSessionUnavailable}
				◌ SESSÃO INEXISTENTE / AGUARDANDO CRIAÇÃO
				{:else if currentSessionStatus === SESSION_STATUS.CREATED}
				◌ CRIADA (PRÉ-LOBBY)
				{:else if currentSessionStatus === SESSION_STATUS.LOBBY}
				◐ EM LOBBY (ABERTA)
				{:else if currentSessionStatus === SESSION_STATUS.LIVE}
				● EM ANDAMENTO (LIVE)
				{:else}
				■ FINALIZADA (FINISHED)
				{/if}
			</div>
		</div>
	</header>

	<!-- NAVEGAÇÃO MULTI-SPA INTERNA E BARRA DE IDENTIDADE -->
	<nav class="spa-navbar" aria-label="Navegação da Experiência Multi-SPA">
		<div class="spa-tabs">
			<button type="button" class="spa-tab {activeSpaView === 'session' ? 'active' : ''}" onclick={()=>
				(activeSpaView = 'session')}
				>
				🎯 Ciclo da sessão e minha cartela
			</button>
			<button type="button" class="spa-tab {activeSpaView === 'board_inspector' ? 'active' : ''}" onclick={()=>
				(activeSpaView = 'board_inspector')}
				>
				🔍 Situação completa dos 20 cartões ({situationalBoard.markedAndOccurred.length}/{PLAYER_BOARD_SIZE}
				marcados e ocorridos)
			</button>
			<button type="button" class="spa-tab {activeSpaView === 'history' ? 'active' : ''}" onclick={()=> {
				activeSpaView = 'history';
				refreshPreviousSessionsHistory();
				}}
				>
				📜 Resultados de sessões anteriores ({previousSessions.length})
			</button>
		</div>

		<div class="identity-cluster">
			{#if isViewingAuthenticatedBoard && connectedParticipant}
			<div class="connected-badge">
				<span class="type-tag">
					{connectedParticipant.participantType === PARTICIPANT_TYPE.TEAM
					? '🏁 Equipe'
					: '👤 Avulso'}
				</span>
				<strong>{currentPlayerRecord?.playerName ?? connectedParticipant.playerName}</strong>
				{#if nameIsLockedBySession}
				<span class="lock-pill" title="Nome congelado porque a sessão já recebeu o estado live">
					🔒 Nome congelado
				</span>
				{/if}
			</div>
			{#if !nameIsLockedBySession}
			<button type="button" class="btn btn-sm btn-secondary" disabled={!canMutateDb} onclick={()=>
				openIdentityModal('register')}
				>
				✏️ Alterar nome/equipe
			</button>
			{/if}
			<button type="button" class="btn btn-sm btn-outline" disabled={!canMutateDb} onclick={()=>
				openIdentityModal('reaccess')}
				>
				🔑 Trocar/reabrir
			</button>
			<button type="button" class="btn btn-sm btn-ghost" onclick={handleDisconnectParticipant}>
				Sair
			</button>
			{:else}
			<button type="button" class="btn btn-sm btn-primary" disabled={!canMutateDb} onclick={()=>
				openIdentityModal('register')}
				>
				🔐 Ingressar/cadastrar equipe ou usuário
			</button>
			<button type="button" class="btn btn-sm btn-secondary" disabled={!canMutateDb} onclick={()=>
				openIdentityModal('reaccess')}
				>
				🔄 Reabir cartela com senha
			</button>
			{/if}
		</div>
	</nav>

	{#if feedbackMessage}
	<div class="alert alert-{feedbackType}" role="status">
		<span>{feedbackMessage}</span>
		<button type="button" class="alert-close" onclick={()=> (feedbackMessage = '')}>✕</button>
	</div>
	{/if}

	<!-- STEPPER DO CICLO DE VIDA DA SESSÃO (REQUISITOS A, B, C, D) -->
	<section class="lifecycle-banner" aria-label="Estágio atual do ciclo de vida da sessão">
		<div class="lifecycle-steps-row">
			<div
				class="step-item {lifecycleStage.stepIndex === 1 ? 'current' : lifecycleStage.stepIndex > 1 ? 'done' : ''}">
				<span class="step-num">a</span>
				<div>
					<strong>Espera por criação</strong>
					<small>Em seguida, aguarde pela inicialização do lobby</small>
				</div>
			</div>
			<div
				class="step-item {lifecycleStage.stepIndex === 2 ? 'current' : lifecycleStage.stepIndex > 2 ? 'done' : ''}">
				<span class="step-num">b</span>
				<div>
					<strong>Ativação ("lobby")</strong>
					<small>Ingresso e montagem</small>
				</div>
			</div>
			<div
				class="step-item {lifecycleStage.stepIndex === 3 ? 'current' : lifecycleStage.stepIndex > 3 ? 'done' : ''}">
				<span class="step-num">c</span>
				<div>
					<strong>Início ("live")</strong>
					<small>Nome congelado • Marcações</small>
				</div>
			</div>
			<div class="step-item {lifecycleStage.stepIndex === 4 ? 'current' : ''}">
				<span class="step-num">d</span>
				<div>
					<strong>Finalização ("finished")</strong>
					<small>Resultado final e pódio</small>
				</div>
			</div>
		</div>

		<div class="lifecycle-callout">
			<span class="stage-pill">{lifecycleStage.badge}</span>
			<h2>{lifecycleStage.title}</h2>
			<p>{lifecycleStage.description}</p>
		</div>
	</section>

	<!-- ========================================================================= -->
	<!-- SPA VIEW 1: CICLO DA SESSÃO & MINHA CARTELA (REQUISITOS A, B, C, D, E, F) -->
	<!-- ========================================================================= -->
	{#if activeSpaView === 'session'}
	{#if isSessionUnavailable}
	<!-- ESTÁGIO A: ESPERA POR CRIAÇÃO DA PRÓXIMA SESSÃO -->
	<section class="card-panel waiting-creation-panel">
		<div class="waiting-icon">⏳</div>
		<h3>Espera ativa pela criação da sessão (<code>bingo/{normalizedSessionInput}</code>)</h3>
		<p>
			A sessão <strong>{normalizedSessionInput}</strong> ainda não foi criada pelo administrador.
			Enquanto o campo <strong>Sessão ativa</strong> apontar para uma sessão inexistente,
			alterações na cartela em cache e no banco de dados permanecem bloqueadas.
		</p>
		<div class="waiting-actions">
			<button type="button" class="btn btn-secondary" onclick={()=> {
				activeSpaView = 'history';
				refreshPreviousSessionsHistory();
				}}
				>
				📜 Ver resultados das sessões anteriores
			</button>
			<a href="/admin" class="btn btn-outline" style="text-decoration: none;">
				⚙️ Ir ao Painel Admin para criar sessão
			</a>
		</div>
	</section>
	{/if}

	{#if snapshot.completedPlayers.length > 0 || currentSessionStatus === SESSION_STATUS.FINISHED}
	<div class="winners-banner">
		<div class="trophy-icon">🏆</div>
		<div>
			<strong>
				{currentSessionStatus === SESSION_STATUS.FINISHED
				? `SESSÃO '${snapshot.sessionId.toUpperCase()}' FINALIZADA!`
				: 'FECHAMENTO DE CARTELA REGISTRADO!'}
			</strong>
			{#if snapshot.winners.length > 0}
			<p>
				Líder(es)/vencedor(es) da sessão:
				{snapshot.winners
				.map((w) => `${w.playerName} (${w.eventsMatchedSoFar}/${PLAYER_BOARD_SIZE} acertos)`)
				.join(', ')}
			</p>
			{:else}
			<p>Sessão encerrada sem jogadores com acertos contabilizados.</p>
			{/if}
		</div>
	</div>
	{/if}

	<div class="main-session-grid">
		<!-- COLUNA ESQUERDA: MONTAGEM, MARCAÇÃO E SITUAÇÃO ATUAL DA CARTELA DO PARTICIPANTE -->
		<div class="board-column">
			{#if !isViewingAuthenticatedBoard}
			<section class="card-panel auth-prompt-card">
				<h3>🔐 Identifique sua equipe ou participação avulsa</h3>
				<p>
					{#if isSessionUnavailable}
					{sessionValidationMsg ||
					buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a cartela em cache ou itens do banco de dados'
					)}
					{:else}
					Você está montando sua <strong>cartela temporária em cache</strong> (sem autenticação).
					Ao autenticar-se nesta sessão ou em outra sessão existente, sua seleção e marcações do
					cache serão transferidas para sua participação autenticada.
					{/if}
				</p>
				<div class="auth-prompt-buttons">
					<button type="button" class="btn btn-primary" disabled={!canMutateDb} onclick={()=>
						openIdentityModal('register')}
						>
						➕ Cadastrar equipe/participante avulso
					</button>
					<button type="button" class="btn btn-secondary" disabled={!canMutateDb} onclick={()=>
						openIdentityModal('reaccess')}
						>
						🔑 Já tenho cartela — reabrir com senha
					</button>
				</div>
			</section>
			{/if}

			<!-- RESUMO SITUACIONAL EM TEMPO REAL DO PARTICIPANTE CONECTADO (REQUISITO E) -->
			<section class="card-panel">
				<div class="panel-header">
					<div>
						<h2>
							{#if isSessionUnavailable}
							🔒 Cartela bloqueada — sessão inexistente (<code>{normalizedSessionInput}</code>)
							{:else if !isViewingAuthenticatedBoard}
							📦 Cartela temporária em cache ({activeSelectedCardIds.length}/{PLAYER_BOARD_SIZE}
							escolhidos)
							{:else if canEditBoardSelection}
							🛠️ Montagem e marcação da sua cartela ({activeSelectedCardIds.length}/{PLAYER_BOARD_SIZE}
							escolhidos)
							{:else}
							🎯 Sua cartela em tempo real — {connectedParticipant?.playerName ?? 'Visitante'}
							{/if}
						</h2>
						<p class="panel-desc">
							{#if isSessionUnavailable}
							Nenhuma edição na cartela em cache nem gravação no sistema é permitida até você informar
							uma sessão já criada no campo <strong>Sessão ativa</strong> (validado ao sair do campo).
							{:else if !isViewingAuthenticatedBoard}
							Cartela salva em cache independente de autenticação (mesmo com a sessão atual em
							<code>"{currentSessionStatus}"</code>). Ela será transferida somente quando você se
							autenticar em uma sessão existente.
							{:else if canEditBoardSelection}
							Enquanto a sessão está em <code>"{currentSessionStatus}"</code> (antes de
							<code>"live"</code>), escolha seus 10 cards e salve sua cartela. Você também já pode
							marcar/consultar qualquer card.
							{:else if isSessionFinished}
							Sessão encerrada (<code>"finished"</code>): a marcação de cartas na cartela está
							bloqueada. Confira abaixo quais cards escolhidos, marcados e não marcados se
							concretizaram.
							{:else}
							Sessão em estado <code>"{currentSessionStatus}"</code>: clique em qualquer um dos seus
							10 cards escolhidos abaixo para <strong>marcar ou desmarcar manualmente</strong> e
							conferir quais se concretizaram.
							{/if}
						</p>
					</div>

					{#if canEditBoardSelection}
					<div class="board-builder-actions">
						<button type="button" class="btn btn-sm btn-outline" disabled={!canEditBoardSelection}
							onclick={handleRandomizeDraftBoard}>
							🎲 Sortear 10 cartas válidas
						</button>
						<button type="button" class="btn btn-sm btn-primary" disabled={busyAction !=='' || !canMutateDb
							|| activeSelectedCardIds.length !==PLAYER_BOARD_SIZE || !draftSelectionValidation.valid}
							onclick={handleSaveMountedBoard}>
							{isViewingAuthenticatedBoard
							? '💾 Salvar cartela'
							: '🔐 Autenticar e transferir cartela'}
						</button>
					</div>
					{/if}
				</div>

				{#if isSessionUnavailable}
				<div class="conflict-alert" role="alert">
					🔒 {sessionValidationMsg ||
					buildMissingSessionErrorMsg(
					normalizedSessionInput,
					'a cartela em cache ou itens do banco de dados'
					)}
				</div>
				{:else if !isViewingAuthenticatedBoard && hasGuestCacheDraft}
				<div class="cache-info-banner">
					📦 Cartela temporária salva em cache local. Autentique-se nesta sessão ou troque para outra
					sessão existente e autentique-se para transferir esta cartela para ela.
				</div>
				{/if}

				<!-- MÉTRICAS SITUACIONAIS EXIGIDAS NO REQUISITO E -->
				<div class="situational-metrics-grid">
					<div class="sit-metric chosen">
						<span class="sit-label">Cards selecionados</span>
						<strong>{situationalBoard.chosenCards.length}/{PLAYER_BOARD_SIZE}</strong>
					</div>
					<div class="sit-metric unselected">
						<span class="sit-label">Cards não selecionados</span>
						<strong>{situationalBoard.unselectedCards.length}/{TOTAL_BINGO_CARDS -
							PLAYER_BOARD_SIZE}</strong>
					</div>
					<div class="sit-metric marked-hit">
						<span class="sit-label">Marcados e validados</span>
						<strong>{situationalBoard.markedAndOccurred.length}</strong>
					</div>
					<div
						class="sit-metric premature-occurred {situationalBoard.prematureMarkedAndOccurred.length > 0 ? 'has-premature' : ''}">
						<span class="sit-label">Ocorridos mas marcados precocemente</span>
						<strong>{situationalBoard.prematureMarkedAndOccurred.length}</strong>
					</div>
					<div class="sit-metric marked-pending">
						<span class="sit-label">Precoces (não ocorridos)</span>
						<strong>{situationalBoard.markedAndNotOccurred.length}</strong>
					</div>
					<div class="sit-metric unmarked-hit">
						<span class="sit-label">Não marcados e ocorridos</span>
						<strong>{situationalBoard.unmarkedAndOccurred.length}</strong>
					</div>
					<div class="sit-metric unselected-hit">
						<span class="sit-label">Não selecionados e ocorridos</span>
						<strong>{situationalBoard.unselectedAndOccurred.length}</strong>
					</div>
				</div>

				{#if situationalBoard.prematureMarkedAndOccurred.length > 0}
				<div class="premature-reminding-banner" role="status">
					⚠️ <strong>Marcação precoce sem efeito detectada
						({situationalBoard.prematureMarkedAndOccurred.map((c) => `#${c.id}`).join(', ')}):</strong>
					{situationalBoard.prematureMarkedAndOccurred.length === 1
					? 'este card foi marcado antes de o evento ocorrer na sessão e não conta na pontuação.'
					: 'estes cards foram marcados antes de os eventos ocorrerem na sessão e não contam na pontuação.'}
					{#if !isSessionFinished}
					Para validar o acerto, clique em <strong>Desmarcar</strong> e marque o card novamente agora que o
					evento já ocorreu.
					{/if}
				</div>
				{/if}

				{#if !draftSelectionValidation.valid && canEditBoardSelection}
				<div class="conflict-alert">
					⚠️ Conflito de exclusão mútua (<code>cardexcludes</code>) entre os cards:
					{draftSelectionValidation.conflicts.map(([a, b]) => `#${a} vs #${b}`).join(', ')}.
					Desmarque um dos itens conflitantes.
				</div>
				{/if}

				<!-- LISTA 1: OS 10 CARDS ESCOLHIDOS NA CARTELA DO PARTICIPANTE -->
				<div class="board-section-block">
					<div class="sub-header">
						<h3>
							✅ Seus cards escolhidos na cartela ({situationalBoard.chosenCards.length} /
							{PLAYER_BOARD_SIZE})
						</h3>
						<small>
							{#if isSessionFinished}
							Sessão encerrada ("finished") — a marcação de cartas na cartela não é mais permitida.
							{:else}
							Clique em "✅ Marcar/desmarcar" para registrar sua marcação manual na cartela.
							{/if}
						</small>
					</div>

					<div class="player-cards-grid">
						{#each situationalBoard.chosenCards as card (card.id)}
						{@const isClosingClaimCandidate =
						isViewingAuthenticatedBoard &&
						currentSessionStatus === SESSION_STATUS.LIVE &&
						situationalBoard.chosenCards.length === PLAYER_BOARD_SIZE &&
						situationalBoard.markedAndOccurred.length ===
						situationalBoard.chosenCards.length - 1 &&
						!card.isMarked &&
						card.hasOccurred}
						<article class="bingo-card chosen-card status-{card.statusKey} {card.isMarked
										? 'is-marked'
										: ''} {card.isEffectiveMark
										? 'has-occurred'
										: card.isPrematureAndOccurred
											? 'is-premature-occurred'
											: card.hasOccurred
												? 'has-occurred'
												: ''}">
							<div class="card-top-bar">
								<span class="card-number">#{card.id}</span>
								<code class="card-alias">{card.alias}</code>
								{#if card.isEffectiveMark && card.markingEpochMs !== null}
								<span class="epoch-pill"
									title="Epoch relativa em tiebreakerBoardMarkings[{card.boardSlotIndex}]: {card.markingEpochMs} ms desde a inicialização do DB (gerada apenas para marcações após a ocorrência do evento; desmarcar remove este carimbo)">
									⏱ {formatRelativeMarkingEpoch(card.markingEpochMs)}
								</span>
								{/if}
								<span class="situation-pill pill-{card.statusKey}">
									{#if card.isEffectiveMark}
									✓ Marcado e concretizado
									{:else if card.isPrematureAndOccurred}
									⚠️ Sem efeito (precoce) • Evento ocorreu
									{:else if card.isMarked && !card.hasOccurred}
									📌 Marcação precoce (sem efeito)
									{:else if !card.isMarked && card.hasOccurred}
									⚡ Ocorreu (não marcado)
									{:else}
									⏳ Aguardando
									{/if}
								</span>
							</div>

							<p class="card-description">{card.guireptext}</p>

							{#if card.isPrematureAndOccurred}
							<small class="premature-card-hint">
								⚠️ Marcado antes da ocorrência do evento — não contabilizado na pontuação.
								{isSessionFinished
								? 'Sessão encerrada sem revalidação.'
								: 'Desmarque e marque novamente para validá-lo.'}
							</small>
							{/if}

							<div class="card-actions-row">
								<button type="button" class="btn btn-sm {card.isPrematureAndOccurred
												? 'btn-premature-warning'
												: card.isMarked
													? 'btn-marked-active'
													: isClosingClaimCandidate
														? 'btn-bingo-claim'
														: 'btn-outline'}" disabled={busyAction !=='' || !canToggleCardMarks} onclick={()=>
									handleToggleManualMark(card.id)}
									>
									{#if isSessionFinished}
									{card.isPrematureAndOccurred
									? '🔒 Marcação precoce sem efeito (sessão encerrada)'
									: card.isMarked
									? '🔒 Marcado por você (sessão encerrada)'
									: '🔒 Sessão encerrada (marcação bloqueada)'}
									{:else if card.isPrematureAndOccurred}
									↺ Desmarcar (sem efeito — remarque para validar)
									{:else if isClosingClaimCandidate}
									🏆 Marcar e reivindicar BINGO!
									{:else}
									{card.isMarked ? '📌 Marcado por você (Desmarcar)' : '⭕ Marcar na cartela'}
									{/if}
								</button>

								{#if canEditBoardSelection}
								<button type="button" class="btn btn-sm btn-ghost" disabled={!canEditBoardSelection}
									onclick={()=> handleToggleDraftCard(card.id)}
									>
									✕ Remover da cartela
								</button>
								{/if}
							</div>
						</article>
						{/each}
					</div>
				</div>

				<!-- LISTA 2: OS 10 CARDS NÃO SELECIONADOS PELO PARTICIPANTE -->
				<div class="board-section-block unselected-block">
					<div class="sub-header">
						<h3>
							🚫 Cards não selecionados na sua cartela ({situationalBoard.unselectedCards.length} /
							{TOTAL_BINGO_CARDS - PLAYER_BOARD_SIZE})
						</h3>
						<small>
							{#if canEditBoardSelection}
							Clique em "+ Incluir na cartela" caso queira substituir um card.
							{:else if isSessionUnavailable}
							Edições bloqueadas enquanto a sessão selecionada não existir.
							{:else}
							Exibindo quais eventos fora da sua cartela se concretizaram ou não durante a sessão.
							{/if}
						</small>
					</div>

					<div class="player-cards-grid unselected-grid">
						{#each situationalBoard.unselectedCards as card (card.id)}
						<article class="bingo-card unselected-card {card.hasOccurred ? 'has-occurred' : ''}">
							<div class="card-top-bar">
								<span class="card-number">#{card.id}</span>
								<code class="card-alias">{card.alias}</code>
								<span
									class="situation-pill {card.hasOccurred ? 'pill-unselected-occurred' : 'pill-muted'}">
									{card.hasOccurred
									? '⚡ Concretizado (fora da cartela)'
									: 'Não selecionado • Não ocorreu'}
								</span>
							</div>

							<p class="card-description">{card.guireptext}</p>

							{#if canEditBoardSelection}
							<div class="card-actions-row">
								<button type="button" class="btn btn-sm btn-outline" disabled={!canEditBoardSelection}
									onclick={()=> handleToggleDraftCard(card.id)}
									>
									+ Incluir na cartela
								</button>
							</div>
							{/if}
						</article>
						{/each}
					</div>
				</div>
			</section>
		</div>

		<!-- COLUNA DIREITA: PLACAR AO VIVO DA SESSÃO & ACESSO RÁPIDO AO HISTÓRICO -->
		<aside class="sidebar-column">
			<section class="card-panel">
				<div class="panel-header">
					<div>
						<h2>🏆 Placar da sessão atual (<code>{snapshot.sessionId}</code>)</h2>
						<p class="panel-desc">
							Classificação oficial em tempo real pelos acertos validados nas cartelas da sessão.
						</p>
					</div>
				</div>

				{#if snapshot.leaderboard.length === 0}
				<div class="empty-state-box">
					<p>Nenhuma equipe ou usuário cadastrado nesta sessão ainda.</p>
				</div>
				{:else}
				<div class="leaderboard-stack">
					{#each snapshot.leaderboard as entry, idx (entry.playerId)}
					{@const isMe = connectedParticipant?.playerId === entry.playerId}
					{@const isBingo =
					Boolean(entry.bingoClaimed) ||
					(isSessionFinished && entry.eventsMatchedSoFar >= PLAYER_BOARD_SIZE)}
					{@const isScoreTied =
					(idx > 0 && snapshot.leaderboard[idx - 1]?.eventsMatchedSoFar === entry.eventsMatchedSoFar) ||
					(idx + 1 < snapshot.leaderboard.length && snapshot.leaderboard[idx +
						1]?.eventsMatchedSoFar===entry.eventsMatchedSoFar)} {@const
						tieProfile=extractParticipantTiebreakerProfile(entry)} {@const
						formattedDecisiveEpoch=formatRelativeMarkingEpoch(tieProfile.decisiveEpochMs)} <div
						class="leader-row {isMe ? 'is-me' : ''} {isBingo ? 'is-bingo' : ''}">
						<div class="leader-info">
							<span class="leader-rank">#{idx + 1}</span>
							<div>
								<strong>
									{entry.playerName}
									{#if isMe}
									<span class="you-tag">VOCÊ</span>
									{/if}
								</strong>
								<small>
									{entry.participantType === PARTICIPANT_TYPE.TEAM
									? '🏁 Equipe inscrita'
									: '👤 Participante avulso'}
									{#if formattedDecisiveEpoch}
									•
									<span class="tiebreak-meta {isScoreTied ? 'is-tied-highlight' : ''}"
										title="Desempate por tiebreakerBoardMarkings[10] ({tieProfile.decisiveEpochMs} ms desde init do DB — menor epoch garante melhor colocação)">
										⏱ {isScoreTied ? `Desempate: ${formattedDecisiveEpoch}` :
										formattedDecisiveEpoch}
									</span>
									{/if}
								</small>
							</div>
						</div>
						<div class="leader-score">
							<strong>{entry.eventsMatchedSoFar}/{PLAYER_BOARD_SIZE}</strong>
							{#if isBingo}
							<span class="bingo-tag">BINGO!</span>
							{/if}
						</div>
				</div>
				{/each}
	</div>
	{/if}
	</section>

	<section class="card-panel">
		<div class="panel-header">
			<div>
				<h2>📜 Sessões anteriores</h2>
				<p class="panel-desc">
					Consulte resultados e pontuações anteriores de todas as equipes e usuários.
				</p>
			</div>
			<button type="button" class="btn btn-sm btn-outline" onclick={()=> {
				activeSpaView = 'history';
				refreshPreviousSessionsHistory();
				}}
				>
				Ver tudo ({previousSessions.length})
			</button>
		</div>

		{#if previousSessions.length === 0}
		<div class="empty-state-box">
			<p>Nenhuma sessão anterior encontrada no armazenamento atual.</p>
			<button type="button" class="btn btn-sm btn-secondary" disabled={busyAction !=='' || !canMutateDb}
				onclick={handleSeedPreviousSessionsDemo}>
				🧪 Carregar 2 sessões anteriores de demonstração
			</button>
		</div>
		{:else}
		<div class="mini-history-list">
			{#each previousSessions.slice(0, 4) as hist (hist.sessionId)}
			<div class="mini-history-item">
				<div>
					<strong>{hist.sessionId}</strong>
					<span class="mini-status status-{hist.status}">{hist.status.toUpperCase()}</span>
				</div>
				<small>
					{hist.leaderboard.length} participante(s) •
					{hist.occurringEventIds.length} ocorrência(s)
				</small>
			</div>
			{/each}
		</div>
		{/if}
	</section>
	</aside>
</div>
{/if}

<!-- ========================================================================= -->
<!-- SPA VIEW 2: INSPETOR SITUACIONAL COMPLETO DA CARTELA (REQUISITO E)        -->
<!-- ========================================================================= -->
{#if activeSpaView === 'board_inspector'}
<section class="card-panel">
	<div class="panel-header">
		<div>
			<h2>🔍 Consulta ampla da cartela (20 eventos do catálogo)</h2>
			<p class="panel-desc">
				Visão consolidada mostrando cards escolhidos, cards não selecionados e quais cards
				marcados e não marcados se concretizaram na sessão <code>{snapshot.sessionId}</code>.
			</p>
		</div>

		<div class="filter-pills">
			<button type="button" class="chip {boardFilterMode === 'all' ? 'active' : ''}" onclick={()=>
				(boardFilterMode = 'all')}
				>
				Todos (20)
			</button>
			<button type="button" class="chip {boardFilterMode === 'chosen' ? 'active' : ''}" onclick={()=>
				(boardFilterMode = 'chosen')}
				>
				Escolhidos ({situationalBoard.chosenCards.length})
			</button>
			<button type="button" class="chip {boardFilterMode === 'unselected' ? 'active' : ''}" onclick={()=>
				(boardFilterMode = 'unselected')}
				>
				Não selecionados ({situationalBoard.unselectedCards.length})
			</button>
			<button type="button" class="chip {boardFilterMode === 'marked_occurred' ? 'active' : ''}" onclick={()=>
				(boardFilterMode = 'marked_occurred')}
				>
				Marcados e validados ({situationalBoard.markedAndOccurred.length})
			</button>
			<button type="button" class="chip {boardFilterMode === 'premature_occurred' ? 'active' : ''}" onclick={()=>
				(boardFilterMode = 'premature_occurred')}
				>
				Sem efeito / precoces ocorridos ({situationalBoard.prematureMarkedAndOccurred.length})
			</button>
			<button type="button" class="chip {boardFilterMode === 'unmarked_occurred' ? 'active' : ''}" onclick={()=>
				(boardFilterMode = 'unmarked_occurred')}
				>
				Não marcados mas concretizados ({situationalBoard.unmarkedAndOccurred.length})
			</button>
		</div>
	</div>

	<div class="inspector-table-wrap">
		<table class="inspector-table">
			<thead>
				<tr>
					<th>ID</th>
					<th>Evento do bingo</th>
					<th>Na sua cartela?</th>
					<th>Marcado por você?</th>
					<th>Concretizado na sessão?</th>
					<th>Detalhamento</th>
				</tr>
			</thead>
			<tbody>
				{#each filteredInspectorCards as card (card.id)}
				<tr>
					<td><strong>#{card.id}</strong></td>
					<td>
						<div>{card.guireptext}</div>
						<code class="card-alias">{card.alias}</code>
					</td>
					<td>
						{#if card.isSelected}
						<span class="badge-yes">✓ Escolhido</span>
						{:else}
						<span class="badge-no">Não selecionado</span>
						{/if}
					</td>
					<td>
						{#if card.isPrematureAndOccurred}
						<span class="badge-premature">
							⚠️ Precoce sem efeito (remarcar)
						</span>
						{:else if card.isMarked && !card.hasOccurred}
						<span class="badge-marked">
							📌 Precoce (evento não ocorreu)
						</span>
						{:else if card.isMarked}
						<span class="badge-marked">
							✓ Marcado e validado{card.markingEpochMs !== null
							? ` (${formatRelativeMarkingEpoch(card.markingEpochMs)})`
							: ''}
						</span>
						{:else}
						<span class="badge-no">Não marcado</span>
						{/if}
					</td>
					<td>
						{#if card.hasOccurred}
						<span class="badge-occurred">⚡ Concretizado</span>
						{:else}
						<span class="badge-no">Não ocorreu</span>
						{/if}
					</td>
					<td><strong>{card.statusLabel}</strong></td>
				</tr>
				{/each}
			</tbody>
		</table>
	</div>
</section>
{/if}

<!-- ========================================================================= -->
<!-- SPA VIEW 3: HISTÓRICO E PONTUAÇÃO DE SESSÕES ANTERIORES (REQUISITO E)     -->
<!-- ========================================================================= -->
{#if activeSpaView === 'history'}
<section class="card-panel">
	<div class="panel-header">
		<div>
			<h2>📜 Resultados e pontuação das sessões de todas as equipes e usuários</h2>
			<p class="panel-desc">
				Consulte o placar consolidado, os vencedores, os eventos concretizados e as cartelas de
				cada participante em todas as sessões anteriores e atuais.
			</p>
		</div>

		<div class="history-toolbar">
			<button type="button" class="btn btn-sm btn-secondary" disabled={busyAction !=='' || !canMutateDb}
				onclick={handleSeedPreviousSessionsDemo}>
				🧪 Popular 2 sessões anteriores de demonstração
			</button>
			<button type="button" class="btn btn-sm btn-outline" disabled={loadingHistory}
				onclick={refreshPreviousSessionsHistory}>
				↻ Atualizar histórico
			</button>
		</div>
	</div>

	{#if previousSessions.length === 0}
	<div class="empty-state-box">
		<p>Nenhuma sessão registrada no histórico ainda.</p>
		<small>
			Clique em <strong>"🧪 Popular 2 sessões anteriores de demonstração"</strong> acima para
			inspecionar resultados completos de sessões anteriores.
		</small>
	</div>
	{:else}
	<div class="history-sessions-list">
		{#each previousSessions as sess (sess.sessionId)}
		{@const isExpanded = expandedHistorySessionId === sess.sessionId}
		<article class="history-session-card">
			<div class="history-card-header">
				<div>
					<div class="history-title-row">
						<h3>Sessão: <code>{sess.sessionId}</code></h3>
						<span class="status-pill status-{sess.status}">
							{sess.status.toUpperCase()}
						</span>
					</div>
					<p class="history-meta">
						Participantes: <strong>{sess.leaderboard.length}</strong> •
						Eventos concretizados: <strong>{sess.occurringEventIds.length}/{TOTAL_BINGO_CARDS}</strong>
						•
						Limiar: <strong>{sess.thresholdDistanceMeters}m</strong>
					</p>
				</div>

				<button type="button" class="btn btn-sm btn-outline" onclick={()=>
					(expandedHistorySessionId = isExpanded ? null : sess.sessionId)}
					>
					{isExpanded ? '▲ Ocultar cartelas' : '▼ Ver placar e cartelas detalhadas'}
				</button>
			</div>

			{#if sess.winners.length > 0}
			<div class="history-winners-strip">
				🏆 Melhor pontuação/vencedor(es):
				{#each sess.winners as w}
				<span class="winner-chip">
					{w.playerName} ({w.eventsMatchedSoFar}/{PLAYER_BOARD_SIZE})
				</span>
				{/each}
			</div>
			{/if}

			<div class="history-leaderboard-grid">
				{#each sess.leaderboard as score, idx (score.playerId)}
				{@const pResult = sess.results.find((r) => r.playerId === score.playerId)}
				{@const histTieProfile = extractParticipantTiebreakerProfile(score)}
				{@const histDecisiveEpoch = formatRelativeMarkingEpoch(histTieProfile.decisiveEpochMs)}
				{@const histScoreTied =
				(idx > 0 && sess.leaderboard[idx - 1]?.eventsMatchedSoFar === score.eventsMatchedSoFar) ||
				(idx + 1 < sess.leaderboard.length && sess.leaderboard[idx +
					1]?.eventsMatchedSoFar===score.eventsMatchedSoFar)} <div class="history-player-card">
					<div class="history-player-top">
						<span>
							<strong>#{idx + 1} {score.playerName}</strong>
							<small>
								({score.participantType === PARTICIPANT_TYPE.TEAM ? 'Equipe' : 'Avulso'})
								{#if histDecisiveEpoch && histScoreTied}
								• <span class="tiebreak-meta is-tied-highlight">⏱ {histDecisiveEpoch}</span>
								{/if}
							</small>
						</span>
						<span class="score-badge">
							{score.eventsMatchedSoFar}/{PLAYER_BOARD_SIZE} pts
						</span>
					</div>

					{#if isExpanded && pResult}
					<div class="history-player-board-details">
						<small>
							Cards acertados:
							{score.matchedCardIds?.length > 0
							? score.matchedCardIds.map((id) => `#${id}`).join(', ')
							: 'Nenhum'}
						</small>
						{#if Array.isArray(pResult.markedCardIds)}
						<small>
							Marcados pelo participante:
							{pResult.markedCardIds.length > 0
							? pResult.markedCardIds.map((id) => `#${id}`).join(', ')
							: 'Nenhum'}
						</small>
						{/if}
						{#if Array.isArray(pResult.prematureMarkedCardIds) && pResult.prematureMarkedCardIds.length > 0}
						<small>
							Marcações precoces sem efeito:
							{pResult.prematureMarkedCardIds.map((id) => `#${id}`).join(', ')}
						</small>
						{/if}
						{#if histDecisiveEpoch}
						<small>
							Epoch decisiva (<code>tiebreakerBoardMarkings</code>):
							<strong>{histDecisiveEpoch}</strong> ({histTieProfile.decisiveEpochMs} ms)
						</small>
						{/if}
					</div>
					{/if}
			</div>
			{/each}
	</div>
	</article>
	{/each}
	</div>
	{/if}
</section>
{/if}

<!-- ========================================================================= -->
<!-- DIÁLOGO MODAL DE FORNECIMENTO DE EQUIPE/USUÁRIO E SENHA (E & F)      -->
<!-- ========================================================================= -->
{#if showIdentityDialog}
<div class="modal-backdrop" role="presentation">
	<div class="identity-dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-identity-title">
		<div class="dialog-header">
			<div>
				<h2 id="dialog-identity-title">
					{dialogMode === 'reaccess'
					? '🔑 Reabrir cartela de equipe/usuário'
					: '🔐 Identificação participativa no Mousetrap Bingo'}
				</h2>
				<p class="dialog-subtitle">
					Nome de participação e senha criptografados em armazenamento.
				</p>
			</div>
			<button type="button" class="dialog-close" aria-label="Fechar diálogo" onclick={()=> (showIdentityDialog
				= false)}
				>
				✕
			</button>
		</div>

		<div class="dialog-mode-tabs">
			<button type="button" class="mode-tab {dialogMode === 'register' ? 'active' : ''}" onclick={()=> {
				dialogMode = 'register';
				dialogServerError = '';
				teamRegistrationError = '';
				}}
				>
				➕ Cadastrar/atualizar participação
			</button>
			<button type="button" class="mode-tab {dialogMode === 'reaccess' ? 'active' : ''}" onclick={()=> {
				dialogMode = 'reaccess';
				dialogServerError = '';
				teamRegistrationError = '';
				}}
				>
				🔄 Reabir cartela existente
			</button>
		</div>

		<!-- AVISO REGULAMENTAR OBRIGATÓRIO (REQUISITO F) -->
		<div class="disclaimer-box" role="note">
			<strong>⚠️ Aviso sobre créditos de participação e inalterabilidade</strong>
			<p style="white-space: pre-line">
				{PARTICIPATION_CREDIT_DISCLAIMER.generic}{PARTICIPATION_CREDIT_DISCLAIMER.individual}</p>
		</div>

		<form class="dialog-form" onsubmit={handleSubmitIdentityDialog}>
			<!-- BOTÃO TOGGLE QUE ALTERNA DA ESQUERDA PARA A DIREITA E VICE-VERSA (REQUISITO F) -->
			<div class="toggle-section">
				<span class="toggle-section-label">Modo de participação no bingo:</span>
				<div class="toggle-control-row">
					<span class="toggle-side-label {!isAvulsoToggleRight ? 'active-side' : ''}">
						🏁 Equipe do torneio
					</span>

					<button type="button" role="switch" aria-checked={isAvulsoToggleRight}
						aria-label="Alternar entre Equipe Inscrita no Torneio (esquerda) e Participação Avulsa (direita)"
						class="lr-toggle-btn {isAvulsoToggleRight ? 'toggle-right' : 'toggle-left'}"
						onclick={handleToggleParticipationType}>
						<span class="lr-toggle-thumb"></span>
					</button>

					<span class="toggle-side-label {isAvulsoToggleRight ? 'active-side' : ''}">
						👤 Participação avulsa
					</span>
				</div>
			</div>

			{#if !isAvulsoToggleRight}
			<!-- MODO ESQUERDA: REPRESENTA UMA EQUIPE INSCRITA NO TORNEIO MOUSETRAP -->
			<div class="field-group">
				<label for="team-select">
					Selecione a equipe inscrita no torneio Mousetrap para associar sua participação a ela:
				</label>
				<select id="team-select" bind:value={selectedTeamId} onchange={()=> {
					teamRegistrationError = '';
					dialogServerError = '';
					}}
					disabled={Boolean(
					connectedParticipant && nameIsLockedBySession && dialogMode === 'register'
					)}
					>
					{#each REGISTERED_TOURNAMENT_TEAMS as team (team.id)}
					<option value={team.id}>
						{team.name} ({team.shortCode})
					</option>
					{/each}
				</select>
				{#if teamRegistrationError && dialogMode === 'register'}
				<small class="field-hint team-registration-error" role="alert">
					{teamRegistrationError}
				</small>
				{:else}
				<small class="field-hint">
					Nome registrado na cartela:
					<strong>
						{REGISTERED_TOURNAMENT_TEAMS.find((t) => t.id === selectedTeamId)?.name}
					</strong>
				</small>
				{/if}
			</div>
			{:else}
			<!-- MODO DIREITA: PARTICIPAÇÃO AVULSA COM VALIDAÇÃO DE 75% DE SEMELHANÇA VOCABULAR E RENOMEAÇÃO (CHECKPOINT 4.3) -->
			<div class="individual-name-fields-row">
				<div class="field-group individual-name-col">
					<label for="custom-participant-name">
						Nome de participação avulsa (não pode conter 75% ou mais das palavras de outro
						participante):
					</label>
					<input id="custom-participant-name" type="text" bind:value={customParticipantName} oninput={()=>
					{
					dialogServerError = '';
					newIndividualNameError = '';
					if (!existingRegisteredIndividualMatch) {
					showNewIndividualNameField = false;
					newCustomParticipantName = '';
					}
					}}
					disabled={Boolean(
					connectedParticipant && nameIsLockedBySession && dialogMode === 'register'
					)}
					placeholder="Ex.: Piloto Fantasma da Colina"
					required
					/>

					<!-- LABEL NA PARTE INFERIOR DO CAMPO DE PREENCHIMENTO DE NOME (REQUISITO F) -->
					{#if originalityLabelError}
					<label for="custom-participant-name" class="originality-error-label" role="alert">
						{originalityLabelError}
					</label>
					{:else if customParticipantName.trim().length > 0 && dialogMode === 'register'}
					{#if existingRegisteredIndividualMatch && showNewIndividualNameField}
					<label for="custom-participant-name" class="originality-ok-label">
						ℹ️ Participante avulso já cadastrado identificado. Informe seu novo nome no campo ao lado.
					</label>
					{:else}
					<label for="custom-participant-name" class="originality-ok-label">
						✓ Nome de participação disponível e dentro dos critérios de originalidade (semelhança
						máxima:
						{Math.round((clientOriginalityCheck.similarityRatio ?? 0) * 100)}%).
					</label>
					{/if}
					{/if}
				</div>

				{#if showNewIndividualNameField && dialogMode === 'register'}
				<div class="field-group individual-name-col">
					<label for="new-custom-participant-name">
						Novo nome de participação avulsa (deve ser diferente do seu atual):
					</label>
					<input id="new-custom-participant-name" type="text" bind:value={newCustomParticipantName}
						oninput={()=> {
					newIndividualNameError = '';
					dialogServerError = '';
					}}
					disabled={Boolean(
					connectedParticipant && nameIsLockedBySession && dialogMode === 'register'
					)}
					placeholder="Digite seu novo nome avulso"
					required
					/>

					{#if newIndividualLabelError}
					<label for="new-custom-participant-name" class="originality-error-label" role="alert">
						{newIndividualLabelError}
					</label>
					{:else if newCustomParticipantName.trim().length > 0}
					<label for="new-custom-participant-name" class="originality-ok-label">
						✓ Novo nome válido (chkIndivEntryDiff: ['{currentIndivEntryDiff.join("', '")}'] • semelhança
						máxima:
						{Math.round((newIndividualOriginalityCheck.similarityRatio ?? 0) * 100)}%).
					</label>
					{/if}
				</div>
				{/if}
			</div>
			{/if}

			<!-- CAMPO DE SENHA CRIPTOGRAFADA NO BACKEND (REQUISITO E) -->
			<div class="field-group">
				<label for="participant-passwd">
					Senha secreta (mínimo 4 caracteres — criptografada em armazenamento):
				</label>
				<input id="participant-passwd" type="password" bind:value={passwdInput}
					placeholder="Digite sua senha para proteger e reabrir sua cartela" required minlength="4" />
				<small class="field-hint">
					Guarde sua senha: ela permite reabrir, marcar e consultar sua cartela a qualquer
					momento posterior à criação da sessão.
				</small>
			</div>

			{#if dialogServerError && dialogServerError !== ORIGINALITY_ERROR_MESSAGE}
			<div class="dialog-error-box" role="alert">
				{dialogServerError}
			</div>
			{/if}

			<div class="dialog-actions">
				<button type="button" class="btn btn-outline" onclick={()=> (showIdentityDialog = false)}
					>
					Cancelar
				</button>
				<button type="submit" class="btn btn-primary" onmouseover={handleConfirmButtonMouseOver}
					onfocus={handleConfirmButtonMouseOver} disabled={dialogSubmitting || (dialogMode==='register' &&
					isAvulsoToggleRight && !showNewIndividualNameField && !clientOriginalityCheck.valid)}>
					{#if dialogSubmitting}
					Processando ação...
					{:else if dialogMode === 'reaccess'}
					🔑 Autenticar e reabrir cartela
					{:else}
					🔐 Confirmar e criptografar participação
					{/if}
				</button>
			</div>
		</form>
	</div>
</div>
{/if}
</div>

<style>
	:global(body) {
		margin: 0;
		font-family:
			'Inter',
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI',
			Roboto,
			sans-serif;
		background-color: #0b1120;
		color: #f8fafc;
		line-height: 1.5;
	}

	.participant-shell {
		width: 100%;
		max-width: 1440px;
		margin: 0 auto;
		padding:
			clamp(0.75rem, 2vw, 1.25rem)
			max(clamp(0.75rem, 2.5vw, 1.5rem), env(safe-area-inset-right, 0px))
			max(clamp(1.75rem, 4vw, 3rem), env(safe-area-inset-bottom, 0px))
			max(clamp(0.75rem, 2.5vw, 1.5rem), env(safe-area-inset-left, 0px));
		display: flex;
		flex-direction: column;
		gap: clamp(0.85rem, 2vw, 1.25rem);
		min-height: 100svh;
	}

	.topbar {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 1rem;
		background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
		border: 1px solid #334155;
		border-radius: 12px;
		padding: clamp(0.9rem, 2vw, 1.15rem) clamp(0.95rem, 2.4vw, 1.5rem);
	}

	.brand {
		display: flex;
		align-items: center;
		gap: 1rem;
		flex: 1 1 auto;
		min-width: 0;
	}

	.brand>div:not(.brand-badge) {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		flex: 1 1 auto;
		min-width: 0;
		gap: 0.3rem 0.75rem;
	}

	.brand>div:not(.brand-badge)>a {
		margin-left: auto;
	}

	.brand-badge {
		background: #38bdf8;
		color: #0f172a;
		font-weight: 800;
		font-size: 0.82rem;
		padding: 0.45rem 0.75rem;
		border-radius: 8px;
		letter-spacing: 0.04em;
		white-space: nowrap;
		flex-shrink: 0;
	}

	h1 {
		margin: 0;
		font-size: clamp(1.05rem, 2.2vw, 1.3rem);
		font-weight: 700;
		line-height: 1.3;
		overflow-wrap: anywhere;
	}

	.subtitle {
		margin: 0.2rem 0 0;
		font-size: 0.85rem;
		color: #94a3b8;
		flex-basis: 100%;
	}

	.topbar-controls {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.session-switcher-group {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 0.25rem;
	}

	.session-switcher {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		font-size: 0.8rem;
		color: #cbd5e1;
	}

	.session-switcher input {
		width: 130px;
		background: #090d16;
		border: 1px solid #475569;
		color: #f8fafc;
		padding: 0.35rem 0.6rem;
		border-radius: 6px;
		font-size: 0.82rem;
	}

	.session-switcher.session-missing input {
		border-color: #ef4444;
		box-shadow: 0 0 0 1px rgba(239, 68, 68, 0.35);
	}

	.session-validation-tag {
		font-size: 0.72rem;
		font-weight: 600;
	}

	.session-validation-tag.missing {
		color: #fca5a5;
	}

	.session-validation-tag.checking {
		color: #93c5fd;
	}

	.cache-info-banner {
		background: rgba(56, 189, 248, 0.14);
		border: 1px solid rgba(56, 189, 248, 0.45);
		color: #bae6fd;
		padding: 0.7rem 1rem;
		border-radius: 8px;
		font-size: 0.84rem;
	}

	.status-pill {
		font-size: 0.78rem;
		font-weight: 700;
		padding: 0.4rem 0.85rem;
		border-radius: 999px;
		letter-spacing: 0.03em;
	}

	.status-uninitialized,
	.status-created {
		background: #334155;
		color: #e2e8f0;
	}

	.status-lobby {
		background: rgba(245, 158, 11, 0.2);
		color: #fbbf24;
		border: 1px solid rgba(245, 158, 11, 0.45);
	}

	.status-live {
		background: rgba(34, 197, 94, 0.2);
		color: #4ade80;
		border: 1px solid rgba(34, 197, 94, 0.5);
	}

	.status-finished {
		background: rgba(239, 68, 68, 0.2);
		color: #fca5a5;
		border: 1px solid rgba(239, 68, 68, 0.5);
	}

	.spa-navbar {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		align-items: center;
		gap: 0.75rem;
		background: #1e293b;
		border: 1px solid #334155;
		border-radius: 12px;
		padding: 0.75rem 1rem;
	}

	.spa-tabs {
		display: flex;
		flex-direction: row;
		flex-wrap: wrap;
		justify-content: center;
		align-items: stretch;
		gap: 0.5rem;
		width: 100%;
		margin: 0 auto;
	}

	.spa-tab {
		background: #0f172a;
		border: 1px solid #334155;
		color: #cbd5e1;
		padding: 0.5rem 0.85rem;
		border-radius: 8px;
		font-size: 0.82rem;
		font-weight: 600;
		line-height: 1.35;
		text-align: center;
		white-space: normal;
		cursor: pointer;
	}

	.spa-tab.active {
		background: #2563eb;
		border-color: #60a5fa;
		color: #ffffff;
	}

	.identity-cluster {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		flex-wrap: wrap;
		margin: 0 auto;
	}

	.connected-badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		max-width: 100%;
		background: #0f172a;
		border: 1px solid #38bdf8;
		padding: 0.35rem 0.75rem;
		border-radius: 8px;
		font-size: 0.84rem;
		overflow-wrap: anywhere;
	}

	.type-tag {
		font-size: 0.74rem;
		color: #38bdf8;
		font-weight: 700;
	}

	.lock-pill {
		font-size: 0.72rem;
		background: rgba(245, 158, 11, 0.2);
		color: #fbbf24;
		padding: 0.1rem 0.45rem;
		border-radius: 4px;
	}

	.lifecycle-banner {
		background: #172033;
		border: 1px solid #334155;
		border-radius: 12px;
		padding: clamp(0.9rem, 2vw, 1.1rem) clamp(0.95rem, 2.2vw, 1.4rem);
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.lifecycle-steps-row {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		align-items: stretch;
		gap: 0.75rem;
		width: 100%;
	}

	.step-item {
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 0.65rem;
		padding: 0.6rem 0.85rem;
		border-radius: 8px;
		background: #0f172a;
		border: 1px solid #1e293b;
		opacity: 0.65;
	}

	.step-item.current {
		opacity: 1;
		border-color: #38bdf8;
		background: rgba(56, 189, 248, 0.12);
	}

	.step-item.done {
		opacity: 0.9;
		border-color: rgba(34, 197, 94, 0.4);
	}

	.step-num {
		width: 26px;
		height: 26px;
		flex-shrink: 0;
		border-radius: 50%;
		background: #334155;
		color: #f8fafc;
		font-weight: 800;
		font-size: 0.8rem;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		text-transform: uppercase;
	}

	.step-item.current .step-num {
		background: #38bdf8;
		color: #0f172a;
	}

	.step-item strong {
		display: block;
		font-size: 0.82rem;
	}

	.step-item small {
		font-size: 0.73rem;
		color: #94a3b8;
	}

	.lifecycle-callout {
		border-top: 1px solid #334155;
		padding-top: 0.85rem;
	}

	.stage-pill {
		display: inline-block;
		font-size: 0.72rem;
		font-weight: 800;
		color: #38bdf8;
		letter-spacing: 0.05em;
		margin-bottom: 0.25rem;
	}

	.lifecycle-callout h2 {
		margin: 0;
		font-size: 1.08rem;
	}

	.lifecycle-callout p {
		margin: 0.3rem 0 0;
		font-size: 0.86rem;
		color: #cbd5e1;
	}

	.waiting-creation-panel {
		text-align: center;
		padding: 2.2rem 1.5rem !important;
		align-items: center;
	}

	.waiting-icon {
		font-size: 2.5rem;
	}

	.waiting-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 0.75rem;
		margin-top: 0.5rem;
	}

	.winners-banner {
		display: flex;
		align-items: center;
		gap: 1rem;
		background: linear-gradient(90deg, rgba(234, 179, 8, 0.22), rgba(34, 197, 94, 0.18));
		border: 2px solid #eab308;
		border-radius: 12px;
		padding: clamp(0.85rem, 2vw, 1rem) clamp(0.95rem, 2.2vw, 1.4rem);
		overflow-wrap: anywhere;
	}

	.trophy-icon {
		font-size: 2rem;
		flex-shrink: 0;
	}

	.main-session-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.35fr) minmax(0, 0.65fr);
		gap: 1.25rem;
		align-items: start;
		width: 100%;
	}

	@media (orientation: portrait), (max-width: 1080px) {
		.main-session-grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	.board-column,
	.sidebar-column {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
		min-width: 0;
		max-width: 100%;
	}

	.card-panel {
		background: #1e293b;
		border: 1px solid #334155;
		border-radius: 12px;
		padding: clamp(0.9rem, 2vw, 1.25rem) clamp(0.9rem, 2.2vw, 1.4rem);
		display: flex;
		flex-direction: column;
		gap: 1rem;
		min-width: 0;
		max-width: 100%;
	}

	.auth-prompt-card {
		border-color: #38bdf8;
		background: linear-gradient(135deg, rgba(30, 58, 138, 0.35), #1e293b);
	}

	.auth-prompt-card h3 {
		margin: 0;
	}

	.auth-prompt-card p {
		margin: 0;
		font-size: 0.88rem;
		color: #cbd5e1;
	}

	.auth-prompt-buttons {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		align-items: center;
		gap: 0.75rem;
		width: 100%;
		margin: 0 auto;
	}

	.panel-header {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.75rem;
	}

	.panel-header>div {
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.panel-header h2 {
		margin: 0;
		font-size: clamp(0.98rem, 1.8vw, 1.08rem);
	}

	.panel-desc {
		margin: 0.25rem 0 0;
		font-size: 0.84rem;
		color: #94a3b8;
	}

	.board-builder-actions {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.situational-metrics-grid {
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		align-items: stretch;
		gap: 0.5rem;
		width: 100%;
	}

	.sit-metric {
		min-width: 0;
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 8px;
		padding: 0.5rem 0.65rem;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
	}

	.sit-metric.marked-hit {
		border-color: #22c55e;
		background: rgba(34, 197, 94, 0.1);
	}

	.sit-metric.premature-occurred.has-premature {
		border-color: #f43f5e;
		background: rgba(244, 63, 94, 0.14);
	}

	.sit-metric.unmarked-hit {
		border-color: #f59e0b;
		background: rgba(245, 158, 11, 0.1);
	}

	.premature-reminding-banner {
		background: rgba(244, 63, 94, 0.15);
		border: 1px solid rgba(244, 63, 94, 0.5);
		color: #fecdd3;
		padding: 0.75rem 1rem;
		border-radius: 8px;
		font-size: 0.84rem;
		line-height: 1.45;
	}

	.bingo-card.is-premature-occurred {
		border-color: #f43f5e;
		background: rgba(244, 63, 94, 0.08);
		box-shadow: inset 0 0 0 1px rgba(244, 63, 94, 0.35);
	}

	.premature-card-hint {
		color: #fda4af;
		font-size: 0.77rem;
		line-height: 1.35;
	}

	.btn-premature-warning {
		background: rgba(244, 63, 94, 0.2);
		color: #fecdd3;
		border-color: #f43f5e;
	}

	.badge-premature {
		color: #fda4af;
		font-weight: 700;
	}

	.sit-label {
		font-size: 0.68rem;
		line-height: 1.25;
		color: #94a3b8;
		text-transform: uppercase;
	}

	.sit-metric strong {
		font-size: 1rem;
		margin-top: 0.2rem;
		white-space: nowrap;
	}

	.conflict-alert {
		background: rgba(239, 68, 68, 0.18);
		border: 1px solid #ef4444;
		color: #fecaca;
		padding: 0.75rem 1rem;
		border-radius: 8px;
		font-size: 0.85rem;
	}

	.board-section-block {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding-top: 0.5rem;
		border-top: 1px solid #334155;
	}

	.sub-header h3 {
		margin: 0;
		font-size: 0.96rem;
	}

	.sub-header small {
		color: #94a3b8;
		font-size: 0.78rem;
	}

	.player-cards-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 265px), 1fr));
		gap: 0.75rem;
	}

	.bingo-card {
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 10px;
		padding: 0.85rem 1rem;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: 0.65rem;
		min-width: 0;
	}

	.bingo-card.is-marked {
		border-color: #38bdf8;
		box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.35);
	}

	.bingo-card.has-occurred {
		border-color: #22c55e;
		background: rgba(34, 197, 94, 0.08);
	}

	.unselected-card {
		opacity: 0.82;
	}

	.card-top-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.4rem;
		flex-wrap: wrap;
	}

	.card-number {
		background: #334155;
		color: #f8fafc;
		font-weight: 700;
		font-size: 0.75rem;
		padding: 0.15rem 0.45rem;
		border-radius: 5px;
	}

	.card-alias {
		color: #38bdf8;
		font-size: 0.76rem;
	}

	.epoch-pill {
		font-size: 0.69rem;
		font-weight: 700;
		padding: 0.12rem 0.45rem;
		border-radius: 999px;
		background: rgba(148, 163, 184, 0.16);
		border: 1px solid rgba(148, 163, 184, 0.35);
		color: #e2e8f0;
		font-variant-numeric: tabular-nums;
	}

	.tiebreak-meta {
		color: #93c5fd;
		font-variant-numeric: tabular-nums;
	}

	.tiebreak-meta.is-tied-highlight {
		color: #fde047;
		font-weight: 700;
	}

	.situation-pill {
		font-size: 0.7rem;
		font-weight: 700;
		padding: 0.15rem 0.5rem;
		border-radius: 999px;
		background: #1e293b;
		color: #cbd5e1;
	}

	.pill-marked_and_occurred {
		background: rgba(34, 197, 94, 0.25);
		color: #4ade80;
	}

	.pill-premature_marked_and_occurred {
		background: rgba(244, 63, 94, 0.24);
		color: #fda4af;
		border: 1px solid rgba(244, 63, 94, 0.45);
	}

	.pill-marked_not_occurred {
		background: rgba(56, 189, 248, 0.22);
		color: #7dd3fc;
	}

	.pill-unmarked_and_occurred {
		background: rgba(245, 158, 11, 0.25);
		color: #fbbf24;
	}

	.pill-unselected-occurred {
		background: rgba(168, 85, 247, 0.25);
		color: #d8b4fe;
	}

	.card-description {
		margin: 0;
		font-size: 0.85rem;
		color: #e2e8f0;
	}

	.card-actions-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.leaderboard-stack {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}

	.leader-row {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		padding: 0.65rem 0.85rem;
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 8px;
		min-width: 0;
	}

	.leader-row.is-me {
		border-color: #38bdf8;
		background: rgba(56, 189, 248, 0.1);
	}

	.leader-row.is-bingo {
		border-color: #eab308;
	}

	.leader-info {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		min-width: 0;
		flex: 1 1 auto;
		overflow-wrap: anywhere;
	}

	.leader-score {
		display: inline-flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.35rem;
		flex-shrink: 0;
	}

	.leader-rank {
		font-weight: 800;
		color: #94a3b8;
		font-size: 0.85rem;
	}

	.leader-info small {
		display: block;
		font-size: 0.73rem;
		color: #94a3b8;
	}

	.you-tag {
		background: #38bdf8;
		color: #0f172a;
		font-size: 0.65rem;
		font-weight: 800;
		padding: 0.08rem 0.35rem;
		border-radius: 4px;
		margin-left: 0.35rem;
	}

	.bingo-tag {
		background: #eab308;
		color: #0f172a;
		font-size: 0.7rem;
		font-weight: 800;
		padding: 0.1rem 0.4rem;
		border-radius: 4px;
		margin-left: 0.35rem;
	}

	/* TABELA DO INSPETOR */
	.filter-pills {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
	}

	.chip {
		background: #0f172a;
		border: 1px solid #334155;
		color: #cbd5e1;
		padding: 0.35rem 0.75rem;
		border-radius: 999px;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.chip.active {
		background: #2563eb;
		border-color: #60a5fa;
		color: #ffffff;
		font-weight: 600;
	}

	.inspector-table-wrap {
		width: 100%;
		max-width: 100%;
		overflow-x: auto;
		-webkit-overflow-scrolling: touch;
		border-radius: 8px;
	}

	.inspector-table {
		width: 100%;
		min-width: 620px;
		border-collapse: collapse;
		font-size: 0.84rem;
	}

	.inspector-table th,
	.inspector-table td {
		text-align: left;
		padding: 0.65rem 0.75rem;
		border-bottom: 1px solid #334155;
	}

	.inspector-table th {
		color: #94a3b8;
		font-size: 0.75rem;
		text-transform: uppercase;
	}

	.badge-yes {
		color: #4ade80;
		font-weight: 600;
	}

	.badge-marked {
		color: #38bdf8;
		font-weight: 600;
	}

	.badge-occurred {
		color: #fbbf24;
		font-weight: 600;
	}

	.badge-no {
		color: #64748b;
	}

	/* HISTÓRICO DE SESSÕES ANTERIORES */
	.history-toolbar {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.history-sessions-list {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.history-session-card {
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 10px;
		padding: 1rem 1.2rem;
		display: flex;
		flex-direction: column;
		gap: 0.8rem;
	}

	.history-card-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.75rem;
	}

	.history-title-row {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.6rem;
		overflow-wrap: anywhere;
	}

	.history-title-row h3 {
		margin: 0;
		font-size: 1rem;
	}

	.history-meta {
		margin: 0.25rem 0 0;
		font-size: 0.82rem;
		color: #94a3b8;
	}

	.history-winners-strip {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.84rem;
		color: #fde047;
	}

	.winner-chip {
		background: rgba(234, 179, 8, 0.2);
		border: 1px solid rgba(234, 179, 8, 0.45);
		padding: 0.15rem 0.55rem;
		border-radius: 999px;
		font-weight: 600;
	}

	.history-leaderboard-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 250px), 1fr));
		gap: 0.65rem;
	}

	.history-player-card {
		background: #1e293b;
		border: 1px solid #334155;
		border-radius: 8px;
		padding: 0.65rem 0.85rem;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.history-player-top {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		font-size: 0.84rem;
	}

	.score-badge {
		background: #0f172a;
		padding: 0.15rem 0.5rem;
		border-radius: 6px;
		font-weight: 700;
		color: #38bdf8;
	}

	.history-player-board-details {
		margin-top: 0.5rem;
		padding-top: 0.5rem;
		border-top: 1px solid #334155;
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		font-size: 0.76rem;
		color: #cbd5e1;
	}

	.mini-history-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.mini-history-item {
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 8px;
		padding: 0.55rem 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		font-size: 0.82rem;
	}

	.mini-status {
		font-size: 0.68rem;
		padding: 0.08rem 0.4rem;
		border-radius: 4px;
		margin-left: 0.4rem;
	}

	/* MODAL DE IDENTIDADE E BOTÃO TOGGLE ESQUERDA <-> DIREITA (REQUISITO F) */
	.modal-backdrop {
		position: fixed;
		inset: 0;
		background: rgba(9, 13, 22, 0.82);
		backdrop-filter: blur(4px);
		display: flex;
		align-items: center;
		justify-content: center;
		padding:
			max(0.75rem, env(safe-area-inset-top, 0px))
			max(0.75rem, env(safe-area-inset-right, 0px))
			max(0.75rem, env(safe-area-inset-bottom, 0px))
			max(0.75rem, env(safe-area-inset-left, 0px));
		overflow-y: auto;
		z-index: 1000;
	}

	.identity-dialog {
		background: #1e293b;
		border: 1px solid #475569;
		border-radius: 14px;
		width: min(100%, 640px);
		max-height: calc(100vh - 1.5rem);
		max-height: calc(100dvh - 1.5rem);
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: clamp(1rem, 2.5vw, 1.5rem);
		display: flex;
		flex-direction: column;
		gap: 1rem;
		box-shadow: 0 20px 50px rgba(0, 0, 0, 0.6);
		margin: auto;
	}

	.dialog-header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
	}

	.dialog-header h2 {
		margin: 0;
		font-size: 1.15rem;
	}

	.dialog-subtitle {
		margin: 0.2rem 0 0;
		font-size: 0.82rem;
		color: #94a3b8;
	}

	.dialog-close {
		background: transparent;
		border: none;
		color: #94a3b8;
		font-size: 1.2rem;
		cursor: pointer;
	}

	.dialog-mode-tabs {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.5rem;
	}

	.mode-tab {
		background: #0f172a;
		border: 1px solid #334155;
		color: #cbd5e1;
		padding: 0.55rem;
		border-radius: 8px;
		font-weight: 600;
		font-size: 0.83rem;
		cursor: pointer;
	}

	.mode-tab.active {
		background: #2563eb;
		border-color: #60a5fa;
		color: #ffffff;
	}

	.disclaimer-box {
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.45);
		border-radius: 10px;
		padding: 0.85rem 1rem;
		font-size: 0.82rem;
		color: #fef3c7;
	}

	.disclaimer-box p {
		margin: 0.3rem 0 0;
		line-height: 1.45;
	}

	.dialog-form {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.toggle-section {
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 10px;
		padding: 0.85rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}

	.toggle-section-label {
		font-size: 0.8rem;
		font-weight: 700;
		color: #cbd5e1;
	}

	.toggle-control-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		flex-wrap: wrap;
	}

	.toggle-side-label {
		font-size: 0.83rem;
		color: #64748b;
		font-weight: 600;
	}

	.toggle-side-label.active-side {
		color: #38bdf8;
		font-weight: 700;
	}

	.lr-toggle-btn {
		position: relative;
		width: 68px;
		height: 34px;
		border-radius: 999px;
		border: 2px solid #38bdf8;
		background: #1e293b;
		cursor: pointer;
		padding: 0;
		transition: background 0.2s ease;
	}

	.lr-toggle-thumb {
		position: absolute;
		top: 3px;
		width: 24px;
		height: 24px;
		border-radius: 50%;
		background: #38bdf8;
		transition: transform 0.22s cubic-bezier(0.4, 0, 0.2, 1);
	}

	.lr-toggle-btn.toggle-left .lr-toggle-thumb {
		left: 4px;
		transform: translateX(0);
	}

	.lr-toggle-btn.toggle-right .lr-toggle-thumb {
		left: 4px;
		transform: translateX(32px);
	}

	.field-group {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.individual-name-fields-row {
		display: flex;
		flex-direction: row;
		align-items: flex-start;
		gap: 0.85rem;
		width: 100%;
	}

	.individual-name-col {
		flex: 1 1 0%;
		min-width: 0;
		justify-content: space-between;
	}

	.field-group label {
		font-size: 0.83rem;
		font-weight: 600;
		color: #e2e8f0;
	}

	.field-group input,
	.field-group select {
		background: #0f172a;
		border: 1px solid #475569;
		color: #f8fafc;
		padding: 0.55rem 0.75rem;
		border-radius: 8px;
		font-size: 0.9rem;
	}

	.field-hint {
		font-size: 0.76rem;
		color: #94a3b8;
	}

	.team-registration-error {
		color: #ef4444;
		font-weight: 700;
	}

	.originality-error-label {
		display: block;
		margin-top: 0.2rem;
		font-size: 0.82rem !important;
		font-weight: 700 !important;
		color: #f87171 !important;
		background: rgba(239, 68, 68, 0.14);
		border: 1px solid rgba(239, 68, 68, 0.45);
		padding: 0.4rem 0.65rem;
		border-radius: 6px;
	}

	.originality-ok-label {
		display: block;
		margin-top: 0.2rem;
		font-size: 0.78rem !important;
		color: #4ade80 !important;
	}

	.dialog-error-box {
		background: rgba(239, 68, 68, 0.18);
		border: 1px solid #ef4444;
		color: #fecaca;
		padding: 0.65rem 0.85rem;
		border-radius: 8px;
		font-size: 0.83rem;
	}

	.dialog-actions {
		display: flex;
		justify-content: flex-end;
		gap: 0.65rem;
		margin-top: 0.25rem;
	}

	/* BOTÕES GERAIS E ALERTAS */
	.btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.35rem;
		font-weight: 600;
		font-size: 0.85rem;
		padding: 0.55rem 1rem;
		border-radius: 8px;
		border: 1px solid transparent;
		cursor: pointer;
	}

	.btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.btn-sm {
		padding: 0.38rem 0.7rem;
		font-size: 0.78rem;
	}

	.btn-primary {
		background: #2563eb;
		color: #ffffff;
	}

	.btn-secondary {
		background: #334155;
		color: #f8fafc;
		border-color: #475569;
	}

	.btn-marked-active {
		background: rgba(56, 189, 248, 0.2);
		color: #38bdf8;
		border-color: #38bdf8;
	}

	.btn-bingo-claim {
		background: linear-gradient(135deg, rgba(234, 179, 8, 0.28), rgba(34, 197, 94, 0.28));
		color: #fde047;
		border-color: #eab308;
		font-weight: 800;
	}

	.btn-bingo-claim:hover:not(:disabled) {
		background: linear-gradient(135deg, rgba(234, 179, 8, 0.4), rgba(34, 197, 94, 0.4));
		border-color: #fde047;
	}

	.btn-outline {
		background: transparent;
		color: #cbd5e1;
		border-color: #475569;
	}

	.btn-ghost {
		background: transparent;
		color: #94a3b8;
	}

	.alert {
		position: fixed;
		top: 0;
		left: 0;
		right: 0;
		width: 100%;
		max-width: 100vw;
		margin: 0;
		box-sizing: border-box;
		z-index: 2000;
		backdrop-filter: blur(50px);
		display: flex;
		justify-content: center;
		gap: 0.5vw;
		align-items: center;
		padding:
			calc(0.75rem + env(safe-area-inset-top, 0px))
			max(1.1rem, env(safe-area-inset-right, 0px))
			1.15rem
			max(1.1rem, env(safe-area-inset-left, 0px));
		border-radius: 0 0 10px 10px;
		font-size: 0.86rem;
	}

	.alert>span {
		text-align: center;
		overflow-wrap: anywhere;
	}

	.alert-info {
		background: rgba(56, 189, 248, 0.15);
		border: 1px solid rgba(56, 189, 248, 0.4);
		color: #bae6fd;
	}

	.alert-success {
		background: rgba(34, 197, 94, 0.15);
		border: 1px solid rgba(34, 197, 94, 0.4);
		color: #bbf7d0;
	}

	.alert-error {
		background: rgba(239, 68, 68, 0.2);
		border: 1px solid rgba(239, 68, 68, 0.5);
		color: #fecaca;
	}

	.alert-close {
		position: absolute;
		bottom: 0;
		left: 50%;
		transform: translate(-50%, 50%);
		width: 28px;
		height: 28px;
		border-radius: 999px;
		background: #0f172a;
		border: 2px solid #64748b;
		color: inherit;
		font-size: 0.88rem;
		font-weight: 800;
		line-height: 1;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 0;
		cursor: pointer;
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.6);
		transition:
			background-color 0.15s ease,
			border-color 0.15s ease,
			transform 0.15s ease;
	}

	.alert-close:hover {
		background: #1e293b;
		border-color: #94a3b8;
		transform: translate(-50%, 50%) scale(1.08);
	}

	.empty-state-box {
		text-align: center;
		padding: 1.5rem 1rem;
		color: #94a3b8;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.6rem;
	}

	/* ========================================================================= */
	/* RESPONSIVIDADE MULTI-ORIENTAÇÃO (PORTRAIT & LANDSCAPE — CHECKPOINT 5.1)   */
	/* ========================================================================= */
	@media (max-width: 1220px), (orientation: portrait) {
		.situational-metrics-grid {
			grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
		}
	}

	@media (max-width: 960px), (orientation: portrait) {
		.lifecycle-steps-row {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}

	@media (orientation: portrait), (max-width: 820px) {
		.topbar {
			flex-direction: column;
			align-items: stretch;
		}

		.brand {
			align-items: flex-start;
		}

		.topbar-controls {
			width: 100%;
			justify-content: space-between;
			align-items: center;
		}

		.session-switcher-group {
			align-items: flex-start;
		}

		.individual-name-fields-row {
			flex-direction: column;
			align-items: stretch;
		}

		.individual-name-col {
			flex: 1 1 auto;
			width: 100%;
		}
	}

	@media (max-width: 640px) {
		.brand {
			flex-direction: column;
			align-items: flex-start;
			gap: 0.65rem;
		}

		.brand>div:not(.brand-badge)>a {
			margin-left: 0;
		}

		.topbar-controls {
			flex-direction: column;
			align-items: stretch;
			gap: 0.65rem;
		}

		.session-switcher-group {
			width: 100%;
			align-items: stretch;
		}

		.session-switcher {
			width: 100%;
			justify-content: space-between;
		}

		.session-switcher input {
			flex: 1 1 auto;
			min-width: 0;
			width: auto;
		}

		.topbar-controls .status-pill {
			width: 100%;
			text-align: center;
		}

		.spa-tabs {
			display: grid;
			grid-template-columns: 1fr;
		}

		.spa-tab {
			width: 100%;
		}

		.identity-cluster {
			width: 100%;
		}

		.winners-banner {
			flex-direction: column;
			align-items: flex-start;
			gap: 0.6rem;
		}

		.board-builder-actions,
		.history-toolbar,
		.waiting-actions,
		.auth-prompt-buttons {
			width: 100%;
		}

		.board-builder-actions .btn,
		.history-toolbar .btn,
		.waiting-actions .btn,
		.auth-prompt-buttons .btn,
		.history-card-header>.btn {
			flex: 1 1 100%;
			width: 100%;
		}
	}

	@media (max-width: 520px) {
		.lifecycle-steps-row {
			grid-template-columns: 1fr;
		}

		.situational-metrics-grid {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}

		.sit-metric:last-child:nth-child(odd) {
			grid-column: 1 / -1;
		}

		.card-actions-row .btn {
			flex: 1 1 100%;
			width: 100%;
		}

		.dialog-mode-tabs {
			grid-template-columns: 1fr;
		}

		.toggle-control-row {
			justify-content: center;
		}

		.dialog-actions {
			flex-direction: column-reverse;
			align-items: stretch;
		}

		.dialog-actions .btn {
			width: 100%;
		}
	}

	@media (max-width: 340px) {
		.situational-metrics-grid {
			grid-template-columns: 1fr;
		}
	}

	@media (orientation: landscape) and (max-height: 600px) {
		.participant-shell {
			padding-top: 0.65rem;
			padding-bottom: 1.5rem;
			gap: 0.75rem;
		}

		.topbar,
		.spa-navbar,
		.lifecycle-banner,
		.card-panel {
			padding: 0.75rem 1rem;
		}

		.modal-backdrop {
			align-items: flex-start;
			padding:
				max(0.5rem, env(safe-area-inset-top, 0px))
				max(0.75rem, env(safe-area-inset-right, 0px))
				max(0.5rem, env(safe-area-inset-bottom, 0px))
				max(0.75rem, env(safe-area-inset-left, 0px));
		}

		.identity-dialog {
			max-height: calc(100vh - 1rem);
			max-height: calc(100dvh - 1rem);
			padding: 0.9rem 1.15rem;
			gap: 0.75rem;
		}

		.disclaimer-box {
			max-height: 26dvh;
			overflow-y: auto;
			padding: 0.65rem 0.85rem;
		}
	}
</style>
