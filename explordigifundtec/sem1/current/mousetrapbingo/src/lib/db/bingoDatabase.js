import {
	collection,
	doc,
	getDoc,
	getDocs,
	onSnapshot,
	orderBy,
	query,
	serverTimestamp,
	updateDoc,
	writeBatch
} from 'firebase/firestore';
import { db as defaultDb, isFirebaseConfigured } from '../firebase/client.js';
import {
	BINGO_CARDS_SEED,
	EXPECTED_NOT_IN_BOARD_COUNT,
	PLAYER_BOARD_SIZE,
	TOTAL_BINGO_CARDS,
	getBingoCardsSeed,
	validateCardSelection
} from './cardingSeed.js';
import {
	ADMIN_ALREADY_REGISTERED_ERR_MSG,
	ADMIN_MIN_PASSWD_LEN,
	MAX_ADMIN_OPERATORS,
	ORIGINALITY_ERROR_MESSAGE,
	PARTICIPANT_TYPE,
	PARTICIPATION_CREDIT_DISCLAIMER,
	TEAM_ALREADY_REGISTERED_ERROR_MESSAGE,
	chkIndivEntryDiff,
	isParticipantNameLocked,
	isValidIndivEntryDiff,
	validateAdminRegistration,
	validateParticipantNameOriginality,
	validateTournamentTeamAvailability
} from './participantValidation.js';
import { REGISTERED_TOURNAMENT_TEAMS } from './tournamentTeamsSeed.js';

export {
	ADMIN_ALREADY_REGISTERED_ERR_MSG,
	ADMIN_MIN_PASSWD_LEN,
	EXPECTED_NOT_IN_BOARD_COUNT,
	MAX_ADMIN_OPERATORS,
	ORIGINALITY_ERROR_MESSAGE,
	PARTICIPANT_TYPE,
	PARTICIPATION_CREDIT_DISCLAIMER,
	PLAYER_BOARD_SIZE,
	REGISTERED_TOURNAMENT_TEAMS,
	TEAM_ALREADY_REGISTERED_ERROR_MESSAGE,
	chkIndivEntryDiff,
	isValidIndivEntryDiff,
	validateAdminRegistration
};

export const BINGO_COLLECTION = 'bingo';
export const ADMINS_COLLECTION = 'bingo_admins';
export const DEFAULT_SESSION_ID = 'default';

export const SUBCOLLECTIONS = Object.freeze({
	CARDING: 'carding',
	RESULTS: 'results',
	SCORES: 'scores',
	LOGS: 'logs'
});

/**
 * Estados possíveis do ciclo de vida do documento `bingo/{sessionId}.status` (CHECKPOINT 4a..4d):
 * - `CREATED`: sessão recém-criada aguardando ativação para "lobby"
 * - `LOBBY`: sessão ativada em espera pelo início ("live")
 * - `LIVE`: sessão do bingo em andamento (nomes de participação inalteráveis)
 * - `FINISHED`: sessão do bingo finalizada
 */
export const SESSION_STATUS = Object.freeze({
	CREATED: 'created',
	LOBBY: 'lobby',
	LIVE: 'live',
	FINISHED: 'finished'
});

/**
 * Normaliza valores de status.
 *
 * @param {string | null | undefined} status
 * @returns {'created' | 'lobby' | 'live' | 'finished' | null}
 */
export function normalizeSessionStatus(status) {
	if (!status) return null;
	if (status === SESSION_STATUS.LIVE) return SESSION_STATUS.LIVE;
	if (status === SESSION_STATUS.CREATED) return SESSION_STATUS.CREATED;
	if (status === SESSION_STATUS.LOBBY) return SESSION_STATUS.LOBBY;
	if (status === SESSION_STATUS.FINISHED) return SESSION_STATUS.FINISHED;
	return null;
}

/**
 * Indica se o status informado representa uma sessão em andamento (`'live'`).
 *
 * @param {string | null | undefined} status
 * @returns {boolean}
 */
export function isSessionLive(status) {
	return status === SESSION_STATUS.LIVE;
}

/**
 * Estados possíveis para cada posição i (0..19) de `results/{playerId}.cardStates`.
 */
export const CARD_STATE = Object.freeze({
	NOT_IN_BOARD: -1,
	UNMARKED: 0,
	MATCHED: 1
});

/**
 * Tipos de operações registradas no log contínuo de administração (CHECKPOINT 3b).
 */
export const LOG_OPERATION_TYPE = Object.freeze({
	SESSION_STARTED: 'session_started',
	DB_INITIALIZED: 'db_initialized',
	PLAYER_INITIALIZED: 'player_initialized',
	CARDS_INITIALIZED: 'cards_initialized',
	EVENT_OCCURRED: 'event_occurred',
	SUBCOLLECTIONS_UPDATED: 'subcollections_updated',
	BOARD_COMPLETED: 'board_completed',
	SESSION_FINISHED: 'session_finished'
});

/**
 * Rótulos legíveis para cada tipo de operação do log administrativo.
 */
export const LOG_OPERATION_LABELS = Object.freeze({
	[LOG_OPERATION_TYPE.SESSION_STARTED]: 'Sessão iniciada',
	[LOG_OPERATION_TYPE.DB_INITIALIZED]: 'DB inicializada',
	[LOG_OPERATION_TYPE.PLAYER_INITIALIZED]: 'Jogadores inicializados',
	[LOG_OPERATION_TYPE.CARDS_INITIALIZED]: 'Cartelas inicializadas',
	[LOG_OPERATION_TYPE.EVENT_OCCURRED]: 'Ocorrência prevista em cartela',
	[LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED]: 'Atualização de subcoleções e documentos',
	[LOG_OPERATION_TYPE.BOARD_COMPLETED]: 'Fechamento de cartela',
	[LOG_OPERATION_TYPE.SESSION_FINISHED]: 'Encerramento de sessão'
});

const STORAGE_KEY_PREFIX = 'mousetrapbingo_state_';
const SESSIONS_INDEX_STORAGE_KEY = 'mousetrapbingo_sessions_index';
const ADMINS_LOCAL_STORAGE_KEY = 'mousetrapbingo_admins_registry';

const localAdminsStore = new Map();

function getOrLoadLocalAdminsStore() {
	if (typeof window !== 'undefined' && window.localStorage) {
		try {
			const raw = window.localStorage.getItem(ADMINS_LOCAL_STORAGE_KEY);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) {
					localAdminsStore.clear();
					for (const [id, data] of parsed) {
						if (id && data) {
							localAdminsStore.set(id, data);
							if (localAdminsStore.size >= MAX_ADMIN_OPERATORS) break;
						}
					}
				}
			}
		} catch {
			// Ignora erro de leitura de localStorage
		}
	}
	return localAdminsStore;
}

function persistLocalAdminsStore() {
	if (typeof window !== 'undefined' && window.localStorage) {
		try {
			const serialized = JSON.stringify(Array.from(localAdminsStore.entries()));
			window.localStorage.setItem(ADMINS_LOCAL_STORAGE_KEY, serialized);
		} catch {
			// Ignora erro de gravação em localStorage
		}
	}
}

/**
 * Armazenamento local em memória (sincronizado com localStorage no navegador)
 * utilizado quando variáveis de ambiente do Firebase não estão configuradas.
 * @type {Map<string, {
 *   session: object | null,
 *   carding: Map<number, object>,
 *   results: Map<string, object>,
 *   scores: Map<string, object>,
 *   logs: Array<object>
 * }>}
 */
const localSessionsStore = new Map();
const localListeners = new Map();
let logSequenceCounter = 0;

function getStorageKey(sessionId) {
	return `${STORAGE_KEY_PREFIX}${sessionId}`;
}

function registerSessionIdInLocalIndex(sessionId) {
	if (!sessionId || typeof window === 'undefined' || !window.localStorage) return;
	try {
		const raw = window.localStorage.getItem(SESSIONS_INDEX_STORAGE_KEY);
		const parsed = raw ? JSON.parse(raw) : [];
		const set = new Set(Array.isArray(parsed) ? parsed : []);
		set.add(sessionId);
		window.localStorage.setItem(SESSIONS_INDEX_STORAGE_KEY, JSON.stringify(Array.from(set)));
	} catch {
		// Ignora falha de escrita no índice de sessões
	}
}

function listKnownLocalSessionIds() {
	const ids = new Set(localSessionsStore.keys());
	if (typeof window !== 'undefined' && window.localStorage) {
		try {
			const rawIndex = window.localStorage.getItem(SESSIONS_INDEX_STORAGE_KEY);
			if (rawIndex) {
				const parsed = JSON.parse(rawIndex);
				if (Array.isArray(parsed)) {
					for (const id of parsed) {
						if (typeof id === 'string' && id.trim()) ids.add(id.trim());
					}
				}
			}
			for (let i = 0; i < window.localStorage.length; i += 1) {
				const key = window.localStorage.key(i);
				if (key && key.startsWith(STORAGE_KEY_PREFIX)) {
					const sessionId = key.slice(STORAGE_KEY_PREFIX.length);
					if (sessionId) ids.add(sessionId);
				}
			}
		} catch {
			// Ignora erro de leitura do localStorage
		}
	}
	return Array.from(ids);
}

/**
 * Constrói a mensagem padronizada de erro quando uma operação tenta alterar dados
 * de uma sessão que ainda não foi criada (inexistente).
 *
 * @param {string} sessionId
 * @param {string} [target='itens do banco de dados']
 * @returns {string}
 */
export function buildMissingSessionErrorMsg(sessionId, target = 'itens do banco de dados') {
	return `Sessão '${sessionId}' não encontrada (inexistente). Não é possível alterar ${target} enquanto a sessão não for criada.`;
}

function reconcileRestoredLocalStore(store) {
	if (!store || !store.session) return store;
	if (!Number.isFinite(store.session.dbInitializedAtMs) || store.session.dbInitializedAtMs <= 0) {
		const fallbackZero = resolveSessionZeroEpochMs(store.session);
		if (fallbackZero > 0) {
			store.session = {
				...store.session,
				dbInitializedAtMs: fallbackZero
			};
		}
	}
	const occurringIds = Array.isArray(store.session.occurringEventIds)
		? store.session.occurringEventIds
		: [];
	for (const [playerId, playerData] of store.results.entries()) {
		const selectedIdsForReconcile =
			Array.isArray(playerData.cardStates) && playerData.cardStates.length === TOTAL_BINGO_CARDS
				? extractBoardSelectionFromStates(playerData.cardStates).selectedCardIds
				: (playerData.selectedCardIds ?? []);
		const rawPremature =
			playerData.prematureMarkedCardIds ?? playerData.ineffectiveMarkedCardIds;
		const reconciledPremature = reconcilePrematureMarkedCardIds({
			selectedCardIds: selectedIdsForReconcile,
			prevMarkedCardIds: playerData.markedCardIds ?? [],
			prevPrematureMarkedCardIds: rawPremature,
			prevCardStates: playerData.cardStates,
			nextMarkedCardIds: playerData.markedCardIds ?? [],
			occurringEventIds: occurringIds
		});
		const progress = computePlayerBoardProgress({
			cardStates: playerData.cardStates,
			selectedCardIds: playerData.selectedCardIds,
			markedCardIds: playerData.markedCardIds ?? [],
			prematureMarkedCardIds: reconciledPremature,
			occurringEventIds: occurringIds
		});
		const prevScore = store.scores.get(playerId) ?? {};
		const rawTiebreaker = Array.isArray(playerData.tiebreakerBoardMarkings)
			? playerData.tiebreakerBoardMarkings
			: prevScore.tiebreakerBoardMarkings;
		const normalizedRaw = normalizeTiebreakerBoardMarkings(rawTiebreaker, PLAYER_BOARD_SIZE);
		const occurringSet = new Set(occurringIds);
		const effectiveMarkedSet = new Set(progress.effectiveMarkedInBoardIds);
		const tiebreakerBoardMarkings = Array.from({ length: PLAYER_BOARD_SIZE }, (_, slotIdx) => {
			const cardId = progress.selectedCardIds[slotIdx];
			if (
				!Number.isInteger(cardId) ||
				!effectiveMarkedSet.has(cardId) ||
				!occurringSet.has(cardId)
			) {
				return null;
			}
			return normalizedRaw[slotIdx];
		});
		const bingoClaimed =
			Boolean(playerData.bingoClaimed) &&
			progress.boardLength === PLAYER_BOARD_SIZE &&
			progress.eventsMatchedSoFar === progress.boardLength;
		store.results.set(playerId, {
			...playerData,
			selectedCardIds: progress.selectedCardIds,
			markedCardIds: progress.markedInBoardIds,
			prematureMarkedCardIds: progress.prematureMarkedCardIds,
			cardStates: progress.cardStates,
			tiebreakerBoardMarkings,
			bingoClaimed
		});
		store.scores.set(playerId, {
			...prevScore,
			playerId,
			playerName: playerData.playerName ?? prevScore.playerName ?? playerId,
			participantType:
				playerData.participantType ?? prevScore.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL,
			teamId: playerData.teamId ?? prevScore.teamId ?? null,
			selectedCardIds: progress.selectedCardIds,
			prematureMarkedCardIds: progress.prematureMarkedCardIds,
			eventsMatchedSoFar: progress.eventsMatchedSoFar,
			matchedCardIds: progress.matchedCardIds,
			tiebreakerBoardMarkings,
			bingoClaimed,
			updatedAt: prevScore.updatedAt ?? playerData.updatedAt ?? null
		});
	}
	return store;
}

function peekLocalSessionStore(sessionId) {
	if (typeof window !== 'undefined' && window.localStorage) {
		try {
			const raw = window.localStorage.getItem(getStorageKey(sessionId));
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed.session?.status === 'live') {
					parsed.session.status = SESSION_STATUS.LIVE;
				}
				if (parsed.session) {
					const restored = reconcileRestoredLocalStore({
						session: parsed.session,
						carding: new Map(parsed.carding ?? []),
						results: new Map(parsed.results ?? []),
						scores: new Map(parsed.scores ?? []),
						logs: Array.isArray(parsed.logs) ? parsed.logs : []
					});
					localSessionsStore.set(sessionId, restored);
					return {
						exists: true,
						sessionId,
						status: normalizeSessionStatus(parsed.session.status) ?? parsed.session.status,
						session: parsed.session
					};
				}
			}
			// Se não existe no localStorage do navegador, remove eventual estado obsoleto em memória
			localSessionsStore.delete(sessionId);
			return { exists: false, sessionId, status: null, session: null };
		} catch {
			return { exists: false, sessionId, status: null, session: null };
		}
	}

	const existing = localSessionsStore.get(sessionId);
	if (existing?.session) {
		return {
			exists: true,
			sessionId,
			status: normalizeSessionStatus(existing.session.status) ?? existing.session.status,
			session: existing.session
		};
	}
	return { exists: false, sessionId, status: null, session: null };
}

function getOrCreateLocalSessionStore(sessionId) {
	if (!localSessionsStore.has(sessionId)) {
		let restored = null;
		if (typeof window !== 'undefined' && window.localStorage) {
			try {
				const raw = window.localStorage.getItem(getStorageKey(sessionId));
				if (raw) {
					const parsed = JSON.parse(raw);
					if (parsed.session?.status === 'live') {
						parsed.session.status = SESSION_STATUS.LIVE;
					}
					restored = reconcileRestoredLocalStore({
						session: parsed.session ?? null,
						carding: new Map(parsed.carding ?? []),
						results: new Map(parsed.results ?? []),
						scores: new Map(parsed.scores ?? []),
						logs: Array.isArray(parsed.logs) ? parsed.logs : []
					});
				}
			} catch {
				// Ignora falha de leitura de localStorage
			}
		}

		localSessionsStore.set(
			sessionId,
			restored ?? {
				session: null,
				carding: new Map(),
				results: new Map(),
				scores: new Map(),
				logs: []
			}
		);
	}
	return localSessionsStore.get(sessionId);
}

function persistLocalSessionStore(sessionId) {
	const store = localSessionsStore.get(sessionId);
	if (!store) return;

	if (typeof window !== 'undefined' && window.localStorage && store.session) {
		try {
			const serialized = JSON.stringify({
				session: store.session,
				carding: Array.from(store.carding.entries()),
				results: Array.from(store.results.entries()),
				scores: Array.from(store.scores.entries()),
				logs: store.logs
			});
			window.localStorage.setItem(getStorageKey(sessionId), serialized);
			registerSessionIdInLocalIndex(sessionId);
		} catch {
			// Ignora erro de quota ou serialização
		}
	}

	const listeners = localListeners.get(sessionId);
	if (listeners) {
		for (const listener of listeners) {
			listener();
		}
	}
}

/**
 * Constrói um objeto de entrada de log padronizado com timestamps precisos.
 *
 * @param {object} params
 * @param {string} params.sessionId
 * @param {string} params.type
 * @param {string} params.message
 * @param {object} [params.details]
 * @param {any} [params.createdAt]
 */
export function createLogEntry({ sessionId, type, message, details = {}, createdAt = null }) {
	const now = new Date();
	logSequenceCounter += 1;
	const timestampMs = now.getTime();
	const timestampIso = now.toISOString();
	const seq = logSequenceCounter;
	const id = `log_${timestampMs}_${String(seq).padStart(4, '0')}`;

	return {
		id,
		sessionId,
		type,
		label: LOG_OPERATION_LABELS[type] ?? type,
		message,
		details,
		timestampIso,
		timestampMs,
		seq,
		createdAt: createdAt ?? timestampIso
	};
}

/**
 * Ordena entradas de log cronologicamente (do mais antigo para o mais recente).
 * @param {Array<object>} logs
 */
export function sortLogsChronologically(logs) {
	return [...logs].sort((a, b) => {
		const timeDiff = (a.timestampMs ?? 0) - (b.timestampMs ?? 0);
		if (timeDiff !== 0) return timeDiff;
		return (a.seq ?? 0) - (b.seq ?? 0);
	});
}

/**
 * Extrai listas derivadas de `selectedCardIds` e `unselectedCardIds` a partir de `cardStates`.
 *
 * @param {number[]} cardStates
 */
export function extractBoardSelectionFromStates(cardStates) {
	const selectedCardIds = [];
	const unselectedCardIds = [];
	if (Array.isArray(cardStates)) {
		cardStates.forEach((state, cardId) => {
			if (state === CARD_STATE.NOT_IN_BOARD) {
				unselectedCardIds.push(cardId);
			} else {
				selectedCardIds.push(cardId);
			}
		});
	}
	return { selectedCardIds, unselectedCardIds };
}

/**
 * Reconcilia o conjunto ordenado `prematureMarkedCardIds` (marcações precoces / sem efeito,
 * feitas quando o `cardId` ainda não constava em `occurringEventIds`).
 *
 * Regras (CHECKPOINT 4.6):
 * - Desmarcar um card remove-o de `markedCardIds` e também de `prematureMarkedCardIds`;
 * - Toda marcação sobre um card cujo evento ainda NÃO consta em `occurringEventIds` no instante
 *   da marcação entra em `prematureMarkedCardIds`;
 * - Um card já presente em `prevPrematureMarkedCardIds` que permaneça marcado continua em
 *   `prematureMarkedCardIds` mesmo após o evento passar a constar em `occurringEventIds`, até
 *   que o participante o desmarque e marque novamente após a ocorrência.
 *
 * @param {object} [params]
 * @param {Iterable<number> | null} [params.selectedCardIds=null]
 * @param {Iterable<number>} [params.prevMarkedCardIds=[]]
 * @param {Iterable<number> | undefined} [params.prevPrematureMarkedCardIds=undefined]
 * @param {number[] | undefined} [params.prevCardStates=undefined]
 * @param {Iterable<number>} [params.nextMarkedCardIds=[]]
 * @param {Iterable<number>} [params.occurringEventIds=[]]
 * @returns {number[]}
 */
export function reconcilePrematureMarkedCardIds({
	selectedCardIds = null,
	prevMarkedCardIds = [],
	prevPrematureMarkedCardIds = undefined,
	prevCardStates = undefined,
	nextMarkedCardIds = [],
	occurringEventIds = []
} = {}) {
	const hasSelectedConstraint = selectedCardIds !== null && selectedCardIds !== undefined;
	const selectedSet = hasSelectedConstraint ? new Set(selectedCardIds) : null;
	const isAllowedCard = (id) =>
		Number.isInteger(id) &&
		id >= 0 &&
		id < TOTAL_BINGO_CARDS &&
		(!selectedSet || selectedSet.has(id));

	const occurringSet = new Set(occurringEventIds ?? []);
	const prevPrematureSet = new Set();

	if (Array.isArray(prevPrematureMarkedCardIds)) {
		for (const id of prevPrematureMarkedCardIds) {
			if (Number.isInteger(id) && id >= 0 && id < TOTAL_BINGO_CARDS) {
				prevPrematureSet.add(id);
			}
		}
	} else if (prevPrematureMarkedCardIds && typeof prevPrematureMarkedCardIds[Symbol.iterator] === 'function') {
		for (const id of prevPrematureMarkedCardIds) {
			if (Number.isInteger(id) && id >= 0 && id < TOTAL_BINGO_CARDS) {
				prevPrematureSet.add(id);
			}
		}
	} else {
		// Inferência para documentos legados sem o campo explícito `prematureMarkedCardIds`
		for (const id of prevMarkedCardIds ?? []) {
			if (!Number.isInteger(id) || id < 0 || id >= TOTAL_BINGO_CARDS) continue;
			if (!occurringSet.has(id)) {
				prevPrematureSet.add(id);
			} else if (
				Array.isArray(prevCardStates) &&
				prevCardStates.length === TOTAL_BINGO_CARDS &&
				prevCardStates[id] === CARD_STATE.UNMARKED
			) {
				prevPrematureSet.add(id);
			}
		}
	}

	const nextPrematureSet = new Set();
	for (const id of nextMarkedCardIds ?? []) {
		if (!isAllowedCard(id)) continue;
		if (!occurringSet.has(id) || prevPrematureSet.has(id)) {
			nextPrematureSet.add(id);
		}
	}

	return Array.from(nextPrematureSet).sort((a, b) => a - b);
}

/**
 * Calcula `cardStates`, `matchedCardIds`, `prematureMarkedCardIds` e `eventsMatchedSoFar`
 * para a cartela de um participante com base nas cartas selecionadas, nas marcações feitas,
 * nas marcações precoces/sem efeito e nas ocorrências registradas na sessão.
 *
 * Marcações precoces (`prematureMarkedCardIds`) NÃO produzem efeito quando o evento ocorre
 * posteriormente: `cardStates[id]` permanece `0` (`CARD_STATE.UNMARKED`) até que o participante
 * desmarque e remarque o card após a ocorrência.
 *
 * @param {object} params
 * @param {number[]} [params.cardStates]
 * @param {number[]} [params.selectedCardIds]
 * @param {Iterable<number>} [params.markedCardIds]
 * @param {Iterable<number>} [params.prematureMarkedCardIds]
 * @param {Iterable<number>} [params.occurringEventIds]
 */
export function computePlayerBoardProgress({
	cardStates,
	selectedCardIds,
	markedCardIds = [],
	prematureMarkedCardIds = [],
	occurringEventIds = []
} = {}) {
	let resolvedSelectedIds = [];
	if (Array.isArray(cardStates) && cardStates.length === TOTAL_BINGO_CARDS) {
		resolvedSelectedIds = extractBoardSelectionFromStates(cardStates).selectedCardIds;
	} else if (Array.isArray(selectedCardIds)) {
		resolvedSelectedIds = selectedCardIds
			.filter((id) => Number.isInteger(id) && id >= 0 && id < TOTAL_BINGO_CARDS)
			.sort((a, b) => a - b);
	}

	const selectedSet = new Set(resolvedSelectedIds);
	const occurringSet = new Set(occurringEventIds ?? []);
	const rawPrematureSet = new Set(
		Array.from(prematureMarkedCardIds ?? []).filter((id) => Number.isInteger(id))
	);
	const markedInBoardSet = new Set();
	const prematureInBoardSet = new Set();
	const effectiveMarkedInBoardSet = new Set();

	for (const id of markedCardIds ?? []) {
		if (Number.isInteger(id) && selectedSet.has(id)) {
			markedInBoardSet.add(id);
			if (!occurringSet.has(id) || rawPrematureSet.has(id)) {
				prematureInBoardSet.add(id);
			} else {
				effectiveMarkedInBoardSet.add(id);
			}
		}
	}

	const nextCardStates = Array.from({ length: TOTAL_BINGO_CARDS }, (_, id) => {
		if (!selectedSet.has(id)) return CARD_STATE.NOT_IN_BOARD;
		return occurringSet.has(id) && effectiveMarkedInBoardSet.has(id)
			? CARD_STATE.MATCHED
			: CARD_STATE.UNMARKED;
	});

	const matchedCardIds = [];
	for (let id = 0; id < nextCardStates.length; id += 1) {
		if (nextCardStates[id] === CARD_STATE.MATCHED) {
			matchedCardIds.push(id);
		}
	}

	const prematureSorted = Array.from(prematureInBoardSet).sort((a, b) => a - b);
	const prematureMarkedAndOccurredIds = prematureSorted.filter((id) => occurringSet.has(id));
	const prematureMarkedPendingIds = prematureSorted.filter((id) => !occurringSet.has(id));

	return {
		selectedCardIds: resolvedSelectedIds,
		markedInBoardIds: Array.from(markedInBoardSet).sort((a, b) => a - b),
		prematureMarkedCardIds: prematureSorted,
		effectiveMarkedInBoardIds: Array.from(effectiveMarkedInBoardSet).sort((a, b) => a - b),
		prematureMarkedAndOccurredIds,
		prematureMarkedPendingIds,
		cardStates: nextCardStates,
		matchedCardIds,
		eventsMatchedSoFar: matchedCardIds.length,
		boardLength: selectedSet.size
	};
}

/**
 * Resolve o marco zero (timestamp em ms da inicialização da sessão no banco de dados)
 * utilizado para calcular as epochs relativas em `tiebreakerBoardMarkings[10]`.
 *
 * @param {object | null | undefined} session
 * @returns {number}
 */
export function resolveSessionZeroEpochMs(session) {
	if (!session || typeof session !== 'object') return 0;
	if (Number.isFinite(session.dbInitializedAtMs) && session.dbInitializedAtMs > 0) {
		return Math.round(session.dbInitializedAtMs);
	}
	const created = session.createdAt;
	if (typeof created === 'number' && Number.isFinite(created) && created > 0) {
		return Math.round(created);
	}
	if (typeof created === 'string') {
		const parsed = Date.parse(created);
		if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
	}
	if (created && typeof created === 'object') {
		if (typeof created.toMillis === 'function') {
			const ms = created.toMillis();
			if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
		}
		if (typeof created.seconds === 'number') {
			const ms = created.seconds * 1000 + Math.floor((created.nanoseconds ?? 0) / 1e6);
			if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
		}
	}
	return 0;
}

/**
 * Cria um vetor `tiebreakerBoardMarkings[10]` inicializado com `null` nas 10 posições da cartela.
 *
 * @param {number} [size=PLAYER_BOARD_SIZE]
 * @returns {Array<number | null>}
 */
export function createEmptyTiebreakerBoardMarkings(size = PLAYER_BOARD_SIZE) {
	return Array.from({ length: size }, () => null);
}

/**
 * Normaliza `tiebreakerBoardMarkings` para exatamente `PLAYER_BOARD_SIZE` (10) posições,
 * preservando inteiros não negativos finitos e convertendo posições vazias/inválidas em `null`.
 *
 * @param {unknown} rawMarkings
 * @param {number} [size=PLAYER_BOARD_SIZE]
 * @returns {Array<number | null>}
 */
export function normalizeTiebreakerBoardMarkings(rawMarkings, size = PLAYER_BOARD_SIZE) {
	const source = Array.isArray(rawMarkings) ? rawMarkings : [];
	return Array.from({ length: size }, (_, idx) => {
		const val = source[idx];
		return typeof val === 'number' && Number.isFinite(val) && val >= 0
			? Math.round(val)
			: null;
	});
}

/**
 * Formata uma epoch relativa (ms desde a inicialização do DB da sessão) para exibição legível.
 *
 * @param {number | null | undefined} epochMs
 * @returns {string | null}
 */
export function formatRelativeMarkingEpoch(epochMs) {
	if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs < 0) {
		return null;
	}
	const totalMs = Math.round(epochMs);
	if (totalMs < 60_000) {
		return `+${(totalMs / 1000).toFixed(3)}s`;
	}
	const totalSec = Math.floor(totalMs / 1000);
	const ms = String(totalMs % 1000).padStart(3, '0');
	const min = Math.floor(totalSec / 60);
	const sec = String(totalSec % 60).padStart(2, '0');
	if (min < 60) {
		return `+${min}m${sec}.${ms}s`;
	}
	const hr = Math.floor(min / 60);
	const remMin = String(min % 60).padStart(2, '0');
	return `+${hr}h${remMin}m${sec}.${ms}s`;
}

/**
 * Calcula o próximo vetor `tiebreakerBoardMarkings[10]` alinhado às 10 cartas ordenadas de
 * `nextSelectedCardIds[0..9]`.
 *
 * Regras de integridade temporal:
 * - A marcação de um card cujo evento ainda NÃO ocorreu em `occurringEventIds` nunca gera
 *   epoch de desempate (`null`);
 * - Se um card foi pré-marcado antes de o evento ocorrer (`prevMarkedSet.has(cardId)` com epoch `null`),
 *   a concretização posterior do evento (ou a marcação de outros cards) não fabrica uma epoch retroativa/instantânea:
 *   sua posição permanece `null` (a menos que seja desmarcado e marcado após a ocorrência);
 * - Novas marcações feitas sobre cards já ocorridos (`!prevMarkedSet.has(cardId) && occurringSet.has(cardId)`)
 *   recebem `nowMs - zeroEpochMs` quando `allowNewMarkEpoch` é verdadeiro;
 * - Cartas já marcadas após a ocorrência preservam sua epoch original, e cartas desmarcadas perdem seu valor (`null`).
 *
 * @param {object} [params]
 * @param {number[]} [params.prevSelectedCardIds=[]]
 * @param {Iterable<number>} [params.prevMarkedCardIds=[]]
 * @param {unknown} [params.prevTiebreakerBoardMarkings=[]]
 * @param {number[]} [params.nextSelectedCardIds=[]]
 * @param {Iterable<number>} [params.nextMarkedCardIds=[]]
 * @param {Iterable<number>} [params.occurringEventIds=[]]
 * @param {number} [params.zeroEpochMs=0]
 * @param {number} [params.nowMs=Date.now()]
 * @param {boolean} [params.allowNewMarkEpoch=true]
 * @returns {Array<number | null>}
 */
export function computeNextTiebreakerBoardMarkings({
	prevSelectedCardIds = [],
	prevMarkedCardIds = [],
	prevPrematureMarkedCardIds = [],
	prevTiebreakerBoardMarkings = [],
	nextSelectedCardIds = [],
	nextMarkedCardIds = [],
	nextPrematureMarkedCardIds = [],
	occurringEventIds = [],
	zeroEpochMs = 0,
	nowMs = Date.now(),
	allowNewMarkEpoch = true
} = {}) {
	const normalizedPrev = normalizeTiebreakerBoardMarkings(
		prevTiebreakerBoardMarkings,
		PLAYER_BOARD_SIZE
	);
	const occurringSet = new Set(occurringEventIds ?? []);
	const prevMarkedSet = new Set(prevMarkedCardIds ?? []);
	const prevPrematureSet = new Set(prevPrematureMarkedCardIds ?? []);
	const nextPrematureSet = new Set(nextPrematureMarkedCardIds ?? []);
	const prevEpochByCardId = new Map();

	if (Array.isArray(prevSelectedCardIds)) {
		for (
			let slotIdx = 0;
			slotIdx < Math.min(PLAYER_BOARD_SIZE, prevSelectedCardIds.length);
			slotIdx += 1
		) {
			const cardId = prevSelectedCardIds[slotIdx];
			const prevEpoch = normalizedPrev[slotIdx];
			if (
				Number.isInteger(cardId) &&
				prevMarkedSet.has(cardId) &&
				!prevPrematureSet.has(cardId) &&
				occurringSet.has(cardId) &&
				prevEpoch !== null
			) {
				prevEpochByCardId.set(cardId, prevEpoch);
			}
		}
	}

	const safeZero = Number.isFinite(zeroEpochMs) && zeroEpochMs > 0 ? zeroEpochMs : 0;
	const relEpoch = Math.max(0, Math.round(nowMs - safeZero));
	const nextMarkedSet = new Set(nextMarkedCardIds ?? []);
	const nextTiebreaker = createEmptyTiebreakerBoardMarkings(PLAYER_BOARD_SIZE);

	if (Array.isArray(nextSelectedCardIds)) {
		for (
			let slotIdx = 0;
			slotIdx < Math.min(PLAYER_BOARD_SIZE, nextSelectedCardIds.length);
			slotIdx += 1
		) {
			const cardId = nextSelectedCardIds[slotIdx];
			if (
				!Number.isInteger(cardId) ||
				!nextMarkedSet.has(cardId) ||
				nextPrematureSet.has(cardId) ||
				!occurringSet.has(cardId)
			) {
				nextTiebreaker[slotIdx] = null;
			} else if (prevEpochByCardId.has(cardId)) {
				nextTiebreaker[slotIdx] = prevEpochByCardId.get(cardId);
			} else if (
				(!prevMarkedSet.has(cardId) || prevPrematureSet.has(cardId)) &&
				allowNewMarkEpoch
			) {
				nextTiebreaker[slotIdx] = relEpoch;
			} else {
				nextTiebreaker[slotIdx] = null;
			}
		}
	}

	return nextTiebreaker;
}

/**
 * Extrai o perfil temporal de desempate a partir de `tiebreakerBoardMarkings[10]`,
 * considerando exclusivamente as epochs de marcações concretizadas (`matchedCardIds`).
 *
 * @param {object} entry
 * @returns {{
 *   concretizedEpochsDesc: number[],
 *   allMarkedEpochsAsc: number[],
 *   decisiveEpochMs: number | null
 * }}
 */
export function extractParticipantTiebreakerProfile(entry) {
	const markings = normalizeTiebreakerBoardMarkings(
		entry?.tiebreakerBoardMarkings,
		PLAYER_BOARD_SIZE
	);
	const selectedIds =
		Array.isArray(entry?.selectedCardIds) && entry.selectedCardIds.length > 0
			? entry.selectedCardIds
			: Array.isArray(entry?.cardStates)
				? extractBoardSelectionFromStates(entry.cardStates).selectedCardIds
				: [];
	const matchedSet = new Set(Array.isArray(entry?.matchedCardIds) ? entry.matchedCardIds : []);

	const concretizedEpochs = [];

	for (let slotIdx = 0; slotIdx < PLAYER_BOARD_SIZE; slotIdx += 1) {
		const epoch = markings[slotIdx];
		if (epoch === null) continue;
		const cardId = selectedIds[slotIdx];
		if (Number.isInteger(cardId)) {
			if (matchedSet.has(cardId)) {
				concretizedEpochs.push(epoch);
			}
		} else if (selectedIds.length === 0 && matchedSet.size > 0) {
			concretizedEpochs.push(epoch);
		}
	}

	const concretizedEpochsDesc = [...concretizedEpochs].sort((x, y) => y - x);
	const allMarkedEpochsAsc = [...concretizedEpochs].sort((x, y) => x - y);
	const decisiveEpochMs =
		concretizedEpochsDesc.length > 0 ? concretizedEpochsDesc[0] : null;

	return {
		concretizedEpochsDesc,
		allMarkedEpochsAsc,
		decisiveEpochMs
	};
}

/**
 * Compara dois participantes empatados em pontos usando `tiebreakerBoardMarkings[10]`.
 * Apenas epochs geradas por marcações feitas após a ocorrência do respectivo evento contam;
 * marcações prévias à ocorrência permanecem sem epoch (`null`, tratadas como `+Infinity`).
 * Quanto menor a epoch relativa de marcação (ms desde a inicialização do DB), melhor a colocação.
 *
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareTiebreakerBoardMarkings(a, b) {
	const score = Math.max(0, Math.min(PLAYER_BOARD_SIZE, a?.eventsMatchedSoFar ?? 0));
	if (score <= 0) return 0;

	const profA = extractParticipantTiebreakerProfile(a);
	const profB = extractParticipantTiebreakerProfile(b);

	const missingCountA = Math.max(0, score - profA.concretizedEpochsDesc.length);
	const missingCountB = Math.max(0, score - profB.concretizedEpochsDesc.length);
	const paddedA = [
		...Array.from({ length: missingCountA }, () => Number.POSITIVE_INFINITY),
		...profA.concretizedEpochsDesc.slice(0, score)
	];
	const paddedB = [
		...Array.from({ length: missingCountB }, () => Number.POSITIVE_INFINITY),
		...profB.concretizedEpochsDesc.slice(0, score)
	];

	for (let i = 0; i < score; i += 1) {
		if (paddedA[i] !== paddedB[i]) {
			return paddedA[i] < paddedB[i] ? -1 : 1;
		}
	}

	return 0;
}

/**
 * Subrotina oficial de cálculo do ranking do bingo (CHECKPOINT 4.5):
 * 1. Total de cards marcados e ocorridos (`eventsMatchedSoFar`, decrescente);
 * 2. Reivindicação de cartela fechada (`bingoClaimed`, decrescente);
 * 3. Desempate temporal por `tiebreakerBoardMarkings[10]` (menor epoch relativa vence, cobrindo 0 a 9+ marcações);
 * 4. Ordem alfabética determinística apenas se houver igualdade absoluta em todos os critérios.
 *
 * @param {Array<object>} entries
 * @returns {Array<object>}
 */
export function rankBingoParticipants(entries) {
	if (!Array.isArray(entries)) return [];
	return [...entries].sort((a, b) => {
		const scoreDiff = (b?.eventsMatchedSoFar ?? 0) - (a?.eventsMatchedSoFar ?? 0);
		if (scoreDiff !== 0) return scoreDiff;

		const claimDiff = Number(Boolean(b?.bingoClaimed)) - Number(Boolean(a?.bingoClaimed));
		if (claimDiff !== 0) return claimDiff;

		const tiebreakDiff = compareTiebreakerBoardMarkings(a, b);
		if (tiebreakDiff !== 0) return tiebreakDiff;

		const nameDiff = String(a?.playerName ?? '').localeCompare(
			String(b?.playerName ?? ''),
			'pt-BR'
		);
		if (nameDiff !== 0) return nameDiff;

		return String(a?.playerId ?? '').localeCompare(String(b?.playerId ?? ''));
	});
}

/**
 * Ordena entradas do placar delegando para a subrotina oficial `rankBingoParticipants`.
 *
 * @param {Array<object>} entries
 */
export function sortLeaderboardEntries(entries) {
	return rankBingoParticipants(entries);
}

function enrichScoresWithResults(scoresList, resultsList) {
	const resultById = new Map((resultsList ?? []).map((r) => [r.playerId, r]));
	return (scoresList ?? []).map((s) => {
		const r = resultById.get(s.playerId);
		const selectedCardIds =
			Array.isArray(s.selectedCardIds) && s.selectedCardIds.length > 0
				? s.selectedCardIds
				: Array.isArray(r?.selectedCardIds) && r.selectedCardIds.length > 0
					? r.selectedCardIds
					: Array.isArray(r?.cardStates)
						? extractBoardSelectionFromStates(r.cardStates).selectedCardIds
						: [];
		const prematureMarkedCardIds = Array.isArray(r?.prematureMarkedCardIds)
			? r.prematureMarkedCardIds
			: Array.isArray(s.prematureMarkedCardIds)
				? s.prematureMarkedCardIds
				: [];
		const tiebreakerBoardMarkings = normalizeTiebreakerBoardMarkings(
			Array.isArray(s.tiebreakerBoardMarkings)
				? s.tiebreakerBoardMarkings
				: r?.tiebreakerBoardMarkings,
			PLAYER_BOARD_SIZE
		);
		return {
			...s,
			selectedCardIds,
			prematureMarkedCardIds,
			tiebreakerBoardMarkings
		};
	});
}

function resolveSessionWinners(leaderboard) {
	if (!Array.isArray(leaderboard) || leaderboard.length === 0) return [];
	const claimants = rankBingoParticipants(
		leaderboard.filter((entry) => Boolean(entry.bingoClaimed))
	);
	if (claimants.length > 0) {
		const topClaimant = claimants[0];
		return claimants.filter((entry) => compareTiebreakerBoardMarkings(topClaimant, entry) === 0);
	}
	const ranked = rankBingoParticipants(leaderboard);
	const top = ranked[0];
	const maxScore = top?.eventsMatchedSoFar ?? 0;
	if (maxScore <= 0) return [];
	return ranked.filter(
		(entry) =>
			(entry.eventsMatchedSoFar ?? 0) === maxScore &&
			compareTiebreakerBoardMarkings(top, entry) === 0
	);
}

function resolveCompletedPlayers(leaderboard, sessionStatus) {
	if (!Array.isArray(leaderboard) || leaderboard.length === 0) return [];
	const isFinished = normalizeSessionStatus(sessionStatus) === SESSION_STATUS.FINISHED;
	return leaderboard.filter(
		(entry) =>
			Boolean(entry.bingoClaimed) ||
			(isFinished && (entry.eventsMatchedSoFar ?? 0) >= PLAYER_BOARD_SIZE)
	);
}

/**
 * Valida se o vetor `cardStates` de `results/{playerId}` possui as 20 posições do catálogo,
 * apenas estados válidos (-1, 0, 1) e exatamente 10 ocorrências de `-1` (`CARD_STATE.NOT_IN_BOARD`),
 * correspondendo aos 10 itens assinalados na cartela do jogador.
 *
 * @param {number[]} cardStates
 * @param {number} [expectedNotInBoardCount=EXPECTED_NOT_IN_BOARD_COUNT]
 * @returns {{
 *   valid: boolean,
 *   notInBoardCount: number,
 *   selectedCount: number,
 *   expectedNotInBoardCount: number,
 *   totalCards: number,
 *   hasInvalidStates: boolean,
 *   reason: string | null
 * }}
 */
export function validatePlayerCardStates(
	cardStates,
	expectedNotInBoardCount = EXPECTED_NOT_IN_BOARD_COUNT
) {
	if (!Array.isArray(cardStates) || cardStates.length !== TOTAL_BINGO_CARDS) {
		return {
			valid: false,
			notInBoardCount: 0,
			selectedCount: 0,
			expectedNotInBoardCount,
			totalCards: TOTAL_BINGO_CARDS,
			hasInvalidStates: true,
			reason: `cardStates deve ser um array de ${TOTAL_BINGO_CARDS} posições (recebido: ${Array.isArray(cardStates) ? cardStates.length : typeof cardStates}).`
		};
	}

	const validStates = new Set([
		CARD_STATE.NOT_IN_BOARD,
		CARD_STATE.UNMARKED,
		CARD_STATE.MATCHED
	]);

	let notInBoardCount = 0;
	let selectedCount = 0;
	let hasInvalidStates = false;

	for (const state of cardStates) {
		if (!validStates.has(state)) {
			hasInvalidStates = true;
		} else if (state === CARD_STATE.NOT_IN_BOARD) {
			notInBoardCount += 1;
		} else {
			selectedCount += 1;
		}
	}

	if (hasInvalidStates) {
		return {
			valid: false,
			notInBoardCount,
			selectedCount,
			expectedNotInBoardCount,
			totalCards: TOTAL_BINGO_CARDS,
			hasInvalidStates: true,
			reason: 'cardStates contém valores de estado inválidos (permitidos: -1, 0, 1).'
		};
	}

	const valid = notInBoardCount === expectedNotInBoardCount;
	const expectedSelectedCount = TOTAL_BINGO_CARDS - expectedNotInBoardCount;

	return {
		valid,
		notInBoardCount,
		selectedCount,
		expectedNotInBoardCount,
		totalCards: TOTAL_BINGO_CARDS,
		hasInvalidStates: false,
		reason: valid
			? null
			: `cardStates inválido: esperadas exatamente ${expectedNotInBoardCount} ocorrências de ${CARD_STATE.NOT_IN_BOARD} (${expectedSelectedCount} itens na cartela), mas foram encontradas ${notInBoardCount} (${selectedCount} itens assinalados).`
	};
}

/**
 * Componente inicializável de modelagem e operações do banco Firestore para o Mousetrap Bingo.
 *
 * Estrutura gerenciada:
 * bingo/{sessionId}
 *  ├── carding/card_{id}   -> { id, alias, guireptext, cardexcludes }
 *  ├── results/{playerId}  -> { playerId, playerName, participantType, teamId, selectedCardIds, unselectedCardIds, markedCardIds, cardStates: number[20], credentials, nameLocked, updatedAt }
 *  ├── scores/{playerId}   -> { playerId, playerName, participantType, teamId, eventsMatchedSoFar: number, matchedCardIds: number[], updatedAt }
 *  └── logs/{logId}        -> { id, type, label, message, details, timestampIso, timestampMs, seq, createdAt }
 */
export class BingoDatabase {
	/**
	 * @param {object} [options]
	 * @param {import('firebase/firestore').Firestore} [options.db]
	 * @param {string} [options.sessionId]
	 * @param {boolean} [options.useLocalFallback]
	 */
	constructor({ db = defaultDb, sessionId = DEFAULT_SESSION_ID, useLocalFallback } = {}) {
		this.db = db;
		this.sessionId = sessionId;
		this.useLocalFallback =
			typeof useLocalFallback === 'boolean'
				? useLocalFallback
				: !isFirebaseConfigured && db === defaultDb;
	}

	/** Referência para `bingo/{sessionId}` */
	get sessionRef() {
		return doc(this.db, BINGO_COLLECTION, this.sessionId);
	}

	/** Referência para `bingo/{sessionId}/carding` */
	get cardingColRef() {
		return collection(this.db, BINGO_COLLECTION, this.sessionId, SUBCOLLECTIONS.CARDING);
	}

	/** Referência para `bingo/{sessionId}/results` */
	get resultsColRef() {
		return collection(this.db, BINGO_COLLECTION, this.sessionId, SUBCOLLECTIONS.RESULTS);
	}

	/** Referência para `bingo/{sessionId}/scores` */
	get scoresColRef() {
		return collection(this.db, BINGO_COLLECTION, this.sessionId, SUBCOLLECTIONS.SCORES);
	}

	/** Referência para `bingo/{sessionId}/logs` */
	get logsColRef() {
		return collection(this.db, BINGO_COLLECTION, this.sessionId, SUBCOLLECTIONS.LOGS);
	}

	/**
	 * Referência para um documento em `bingo/{sessionId}/carding/card_{id}`
	 * @param {number} cardId
	 */
	cardDocRef(cardId) {
		return doc(this.cardingColRef, `card_${cardId}`);
	}

	/**
	 * Referência para `bingo/{sessionId}/results/{playerId}`
	 * @param {string} playerId
	 */
	resultDocRef(playerId) {
		return doc(this.resultsColRef, playerId);
	}

	/**
	 * Referência para `bingo/{sessionId}/scores/{playerId}`
	 * @param {string} playerId
	 */
	scoreDocRef(playerId) {
		return doc(this.scoresColRef, playerId);
	}

	/**
	 * Referência para `bingo/{sessionId}/logs/{logId}`
	 * @param {string} logId
	 */
	logDocRef(logId) {
		return doc(this.logsColRef, logId);
	}

	/**
	 * Registra entradas de log no armazenamento local e, quando no modo Firestore,
	 * adiciona ao batch fornecido ou grava em um novo writeBatch.
	 *
	 * @param {Array<{ type: string, message: string, details?: object }>} rawEntries
	 * @param {import('firebase/firestore').WriteBatch} [existingBatch]
	 * @param {any} [firestoreTimestamp]
	 */
	async _recordLogs(rawEntries, existingBatch = null, firestoreTimestamp = null) {
		const store = getOrCreateLocalSessionStore(this.sessionId);
		const createdEntries = rawEntries.map((item) =>
			createLogEntry({
				sessionId: this.sessionId,
				type: item.type,
				message: item.message,
				details: item.details ?? {},
				createdAt: this.useLocalFallback ? null : (firestoreTimestamp ?? serverTimestamp())
			})
		);

		store.logs.push(
			...createdEntries.map((entry) => ({
				...entry,
				createdAt: entry.timestampIso
			}))
		);

		if (!this.useLocalFallback) {
			if (existingBatch) {
				for (const entry of createdEntries) {
					existingBatch.set(this.logDocRef(entry.id), entry);
				}
			} else {
				try {
					const logBatch = writeBatch(this.db);
					for (const entry of createdEntries) {
						logBatch.set(this.logDocRef(entry.id), entry);
					}
					await logBatch.commit();
				} catch {
					// Mantém o log em memória caso o commit isolado de log não seja suportado por um mock
				}
			}
		}

		persistLocalSessionStore(this.sessionId);
		return createdEntries;
	}

	/**
	 * Inicializa o documento da sessão e popula as 20 cartas na subcoleção `carding`.
	 *
	 * @param {object} [options]
	 * @param {number} [options.thresholdDistanceMeters=1550] Valor de 'x' para as cartas 13 e 14
	 * @param {boolean} [options.overwrite=false] Se verdadeiro, recria a sessão mesmo se já existir
	 * @param {'created' | 'lobby'} [options.initialStatus=SESSION_STATUS.LOBBY] Status inicial da sessão criada
	 */
	async init({
		thresholdDistanceMeters = 1550,
		overwrite = false,
		initialStatus = SESSION_STATUS.LOBBY
	} = {}) {
		const resolvedStatus =
			initialStatus === SESSION_STATUS.CREATED ? SESSION_STATUS.CREATED : SESSION_STATUS.LOBBY;

		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			if (!overwrite && store.session) {
				return { initialized: false, sessionId: this.sessionId, data: store.session };
			}

			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();
			const sessionData = {
				sessionId: this.sessionId,
				thresholdDistanceMeters,
				status: resolvedStatus,
				occurringEventIds: [],
				registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({ ...t })),
				dbInitializedAtMs: nowMs,
				createdAt: nowIso,
				updatedAt: nowIso
			};

			store.session = sessionData;
			store.carding.clear();
			if (overwrite) {
				store.results.clear();
				store.scores.clear();
			}

			for (const card of getBingoCardsSeed(thresholdDistanceMeters)) {
				store.carding.set(card.id, {
					id: card.id,
					alias: card.alias,
					guireptext: card.guireptext,
					cardexcludes: [...card.cardexcludes]
				});
			}

			await this._recordLogs([
				{
					type: LOG_OPERATION_TYPE.DB_INITIALIZED,
					message: `DB inicializada: sessão 'bingo/${this.sessionId}' configurada com status '${resolvedStatus}' (limiar: ${thresholdDistanceMeters}m).`,
					details: {
						path: `${BINGO_COLLECTION}/${this.sessionId}`,
						status: resolvedStatus,
						thresholdDistanceMeters,
						overwrite
					}
				},
				{
					type: LOG_OPERATION_TYPE.CARDS_INITIALIZED,
					message: `Cartelas inicializadas (catálogo): ${BINGO_CARDS_SEED.length} cartas-evento registradas em 'bingo/${this.sessionId}/${SUBCOLLECTIONS.CARDING}' (card_0 a card_19).`,
					details: {
						subcollection: `${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.CARDING}`,
						cardsCount: BINGO_CARDS_SEED.length
					}
				},
				{
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Atualização de subcoleções e documentos: documento 'bingo/${this.sessionId}' e 20 documentos em '${SUBCOLLECTIONS.CARDING}' sincronizados.`,
					details: {
						updatedCollections: [
							`${BINGO_COLLECTION}/${this.sessionId}`,
							`${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.CARDING}`
						]
					}
				}
			]);

			return { initialized: true, sessionId: this.sessionId, data: sessionData };
		}

		if (!overwrite) {
			const existingSnap = await getDoc(this.sessionRef);
			if (existingSnap.exists()) {
				return { initialized: false, sessionId: this.sessionId, data: existingSnap.data() };
			}
		}

		const batch = writeBatch(this.db);
		const timestamp = serverTimestamp();
		const nowMs = Date.now();

		const sessionData = {
			sessionId: this.sessionId,
			thresholdDistanceMeters,
			status: resolvedStatus,
			occurringEventIds: [],
			registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({ ...t })),
			dbInitializedAtMs: nowMs,
			createdAt: timestamp,
			updatedAt: timestamp
		};

		batch.set(this.sessionRef, sessionData);

		for (const card of getBingoCardsSeed(thresholdDistanceMeters)) {
			batch.set(this.cardDocRef(card.id), {
				id: card.id,
				alias: card.id !== undefined ? card.alias : '',
				guireptext: card.guireptext,
				cardexcludes: [...card.cardexcludes]
			});
		}

		await this._recordLogs(
			[
				{
					type: LOG_OPERATION_TYPE.DB_INITIALIZED,
					message: `DB inicializada: sessão 'bingo/${this.sessionId}' configurada com status '${resolvedStatus}' (limiar: ${thresholdDistanceMeters}m).`,
					details: {
						path: `${BINGO_COLLECTION}/${this.sessionId}`,
						status: resolvedStatus,
						thresholdDistanceMeters,
						overwrite
					}
				},
				{
					type: LOG_OPERATION_TYPE.CARDS_INITIALIZED,
					message: `Cartelas inicializadas (catálogo): ${BINGO_CARDS_SEED.length} cartas-evento registradas em 'bingo/${this.sessionId}/${SUBCOLLECTIONS.CARDING}' (card_0 a card_19).`,
					details: {
						subcollection: `${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.CARDING}`,
						cardsCount: BINGO_CARDS_SEED.length
					}
				},
				{
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Atualização de subcoleções e documentos: documento 'bingo/${this.sessionId}' e 20 documentos em '${SUBCOLLECTIONS.CARDING}' sincronizados.`,
					details: {
						updatedCollections: [
							`${BINGO_COLLECTION}/${this.sessionId}`,
							`${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.CARDING}`
						]
					}
				}
			],
			batch,
			timestamp
		);

		await batch.commit();
		return { initialized: true, sessionId: this.sessionId, data: sessionData };
	}

	/**
	 * Verifica sem criar registros colaterais se o documento da sessão `bingo/{sessionId}` existe.
	 *
	 * @returns {Promise<{ exists: boolean, sessionId: string, status: string | null, session: object | null }>}
	 */
	async checkSessionExists() {
		if (this.useLocalFallback) {
			return peekLocalSessionStore(this.sessionId);
		}

		const sessionSnap = await getDoc(this.sessionRef);
		if (!sessionSnap.exists()) {
			return {
				exists: false,
				sessionId: this.sessionId,
				status: null,
				session: null
			};
		}
		const raw = sessionSnap.data();
		const normalizedStatus = normalizeSessionStatus(raw?.status) ?? raw?.status ?? null;
		return {
			exists: true,
			sessionId: this.sessionId,
			status: normalizedStatus,
			session: { ...raw, status: normalizedStatus }
		};
	}

	/**
	 * Hidrata silenciosamente os metadados de uma sessão no fallback em memória do servidor Node
	 * quando a sessão já foi validada como existente no cliente local.
	 *
	 * @param {{ status?: string, thresholdDistanceMeters?: number, occurringEventIds?: number[] }} [meta]
	 */
	hydrateLocalFallbackSession({
		status = SESSION_STATUS.LOBBY,
		thresholdDistanceMeters = 1550,
		occurringEventIds,
		dbInitializedAtMs
	} = {}) {
		if (!this.useLocalFallback) return;
		const store = getOrCreateLocalSessionStore(this.sessionId);
		const normalizedStatus = normalizeSessionStatus(status) ?? SESSION_STATUS.LOBBY;
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const resolvedZeroMs =
			typeof dbInitializedAtMs === 'number' &&
			Number.isFinite(dbInitializedAtMs) &&
			dbInitializedAtMs > 0
				? Math.round(dbInitializedAtMs)
				: null;
		if (!store.session) {
			store.session = {
				sessionId: this.sessionId,
				thresholdDistanceMeters,
				status: normalizedStatus,
				occurringEventIds: Array.isArray(occurringEventIds) ? [...occurringEventIds] : [],
				registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({ ...t })),
				dbInitializedAtMs: resolvedZeroMs ?? nowMs,
				createdAt: nowIso,
				updatedAt: nowIso
			};
		} else {
			store.session = {
				...store.session,
				status: normalizedStatus,
				...(resolvedZeroMs ? { dbInitializedAtMs: resolvedZeroMs } : {}),
				...(Array.isArray(occurringEventIds)
					? { occurringEventIds: [...occurringEventIds] }
					: {})
			};
		}
		if (store.carding.size === 0) {
			for (const card of getBingoCardsSeed(thresholdDistanceMeters)) {
				store.carding.set(card.id, {
					id: card.id,
					alias: card.alias,
					guireptext: card.guireptext,
					cardexcludes: [...card.cardexcludes]
				});
			}
		}
	}

	/**
	 * Ativa a sessão para o estado `'lobby'` (transição de `'created'` -> `'lobby'`, ou reabertura do lobby).
	 */
	async activateLobby() {
		return this.updateSessionStatus(SESSION_STATUS.LOBBY, { reason: 'activate_lobby' });
	}

	/**
	 * Inicializa um jogador nas subcoleções paralelas `results/{playerId}` e `scores/{playerId}`,
	 * validando a presença exata de 10 ocorrências de `-1` em `cardStates` (10 itens na cartela),
	 * exclusões mútuas (`cardexcludes`), originalidade nominal (quando `enforceOriginality: true`)
	 * e sincronizando com `occurringEventIds` caso existam.
	 *
	 * @param {object} params
	 * @param {string} params.playerId
	 * @param {string} params.playerName
	 * @param {number[]} params.selectedCardIds IDs (0..19) selecionados para a cartela do jogador
	 * @param {'team' | 'individual'} [params.participantType='individual']
	 * @param {string | null} [params.teamId=null]
	 * @param {number[]} [params.markedCardIds=[]] IDs de cartas marcadas manualmente pelo participante
	 * @param {object | null} [params.credentials=null] Pacote criptografado de nome e senha gerado no backend
	 * @param {boolean} [params.enforceOriginality=false] Se verdadeiro, valida a regra dos 75% de palavras para avulsos
	 */
	async initPlayer({
		playerId,
		playerName,
		selectedCardIds,
		participantType = PARTICIPANT_TYPE.INDIVIDUAL,
		teamId = null,
		markedCardIds = undefined,
		prematureMarkedCardIds = undefined,
		tiebreakerBoardMarkings = undefined,
		credentials = null,
		enforceOriginality = false
	}) {
		if (!Array.isArray(selectedCardIds)) {
			throw new TypeError('selectedCardIds deve ser um array de IDs de cartas.');
		}

		const selectedSet = new Set(selectedCardIds);
		if (selectedSet.size !== selectedCardIds.length) {
			throw new Error('Seleção de cartela inválida; existem IDs de cartas duplicados.');
		}

		const initialCardStates = Array.from({ length: TOTAL_BINGO_CARDS }, (_, id) =>
			selectedSet.has(id) ? CARD_STATE.UNMARKED : CARD_STATE.NOT_IN_BOARD
		);

		const stateValidation = validatePlayerCardStates(initialCardStates);
		if (!stateValidation.valid) {
			throw new Error(
				`Inicialização de results/${playerId} inválida: ${stateValidation.reason}`
			);
		}

		const validation = validateCardSelection(selectedCardIds);
		if (!validation.valid) {
			const pairs = validation.conflicts.map(([a, b]) => `${a} vs ${b}`).join(', ');
			throw new Error(`Seleção de cartela inválida; conflitos em cardexcludes: ${pairs}`);
		}

		const sortedSelectedIds = [...selectedCardIds].sort((a, b) => a - b);
		const unselectedCardIds = Array.from({ length: TOTAL_BINGO_CARDS }, (_, id) => id).filter(
			(id) => !selectedSet.has(id)
		);
		const hasExplicitMarkedCards = Array.isArray(markedCardIds);
		const cleanMarkedCardIds = hasExplicitMarkedCards
			? Array.from(
				new Set(
					markedCardIds.filter(
						(id) => Number.isInteger(id) && id >= 0 && id < TOTAL_BINGO_CARDS
					)
				)
			).sort((a, b) => a - b)
			: [];

		if (this.useLocalFallback) {
			const existence = peekLocalSessionStore(this.sessionId);
			if (!existence.exists) {
				throw new Error(buildMissingSessionErrorMsg(this.sessionId));
			}
			const store = getOrCreateLocalSessionStore(this.sessionId);
			const existingPlayer = store.results.get(playerId);
			const currentStatus = store.session?.status ?? null;

			if (
				existingPlayer &&
				isParticipantNameLocked(currentStatus) &&
				existingPlayer.playerName !== playerName
			) {
				throw new Error(
					'O nome de participação não pode ser alterado após a sessão receber o estado "live".'
				);
			}

			if (enforceOriginality && participantType === PARTICIPANT_TYPE.INDIVIDUAL) {
				const originality = validateParticipantNameOriginality(
					playerName,
					Array.from(store.results.values()),
					{ excludePlayerId: playerId, includeRegisteredTeams: true }
				);
				if (!originality.valid) {
					throw new Error(originality.error ?? ORIGINALITY_ERROR_MESSAGE);
				}
			}

			const occurringIds = store.session?.occurringEventIds ?? [];
			const effectiveMarkedIds = hasExplicitMarkedCards
				? cleanMarkedCardIds
				: (existingPlayer?.markedCardIds ?? []);
			const rawPrevPremature = Array.isArray(prematureMarkedCardIds)
				? prematureMarkedCardIds
				: existingPlayer
					? (existingPlayer.prematureMarkedCardIds ?? existingPlayer.ineffectiveMarkedCardIds)
					: [];
			const prevMarkedForPremature = Array.isArray(prematureMarkedCardIds)
				? effectiveMarkedIds
				: (existingPlayer?.markedCardIds ?? []);
			const reconciledPrematureIds = reconcilePrematureMarkedCardIds({
				selectedCardIds: sortedSelectedIds,
				prevMarkedCardIds: prevMarkedForPremature,
				prevPrematureMarkedCardIds: rawPrevPremature,
				prevCardStates: existingPlayer?.cardStates,
				nextMarkedCardIds: effectiveMarkedIds,
				occurringEventIds: occurringIds
			});
			const progress = computePlayerBoardProgress({
				selectedCardIds: sortedSelectedIds,
				markedCardIds: effectiveMarkedIds,
				prematureMarkedCardIds: reconciledPrematureIds,
				occurringEventIds: occurringIds
			});
			const nowMs = Date.now();
			const zeroEpochMs = resolveSessionZeroEpochMs(store.session);
			const prevSelectedForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
				? sortedSelectedIds
				: Array.isArray(existingPlayer?.selectedCardIds)
					? existingPlayer.selectedCardIds
					: extractBoardSelectionFromStates(existingPlayer?.cardStates ?? []).selectedCardIds;
			const prevMarkedForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
				? progress.markedInBoardIds
				: (existingPlayer?.markedCardIds ?? []);
			const prevPrematureForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
				? progress.prematureMarkedCardIds
				: Array.isArray(existingPlayer?.prematureMarkedCardIds)
					? existingPlayer.prematureMarkedCardIds
					: [];
			const prevMarkingsForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
				? tiebreakerBoardMarkings
				: (existingPlayer?.tiebreakerBoardMarkings ?? []);
			const nextTiebreaker = computeNextTiebreakerBoardMarkings({
				prevSelectedCardIds: prevSelectedForTiebreaker,
				prevMarkedCardIds: prevMarkedForTiebreaker,
				prevPrematureMarkedCardIds: prevPrematureForTiebreaker,
				prevTiebreakerBoardMarkings: prevMarkingsForTiebreaker,
				nextSelectedCardIds: sortedSelectedIds,
				nextMarkedCardIds: progress.markedInBoardIds,
				nextPrematureMarkedCardIds: progress.prematureMarkedCardIds,
				occurringEventIds: occurringIds,
				zeroEpochMs,
				nowMs
			});
			const bingoClaimed =
				Boolean(existingPlayer?.bingoClaimed) &&
				progress.boardLength === PLAYER_BOARD_SIZE &&
				progress.eventsMatchedSoFar === progress.boardLength;

			const nowIso = new Date(nowMs).toISOString();
			const resultPayload = {
				playerId,
				playerName,
				participantType,
				teamId: teamId ?? null,
				selectedCardIds: sortedSelectedIds,
				unselectedCardIds,
				markedCardIds: progress.markedInBoardIds,
				prematureMarkedCardIds: progress.prematureMarkedCardIds,
				cardStates: progress.cardStates,
				tiebreakerBoardMarkings: nextTiebreaker,
				bingoClaimed,
				credentials: credentials ?? existingPlayer?.credentials ?? null,
				nameLocked: isParticipantNameLocked(currentStatus),
				updatedAt: nowIso
			};

			const scorePayload = {
				playerId,
				playerName,
				participantType,
				teamId: teamId ?? null,
				selectedCardIds: sortedSelectedIds,
				prematureMarkedCardIds: progress.prematureMarkedCardIds,
				eventsMatchedSoFar: progress.eventsMatchedSoFar,
				matchedCardIds: progress.matchedCardIds,
				tiebreakerBoardMarkings: nextTiebreaker,
				bingoClaimed,
				updatedAt: nowIso
			};

			store.results.set(playerId, resultPayload);
			store.scores.set(playerId, scorePayload);

			const logEntries = [
				{
					type: LOG_OPERATION_TYPE.PLAYER_INITIALIZED,
					message: `Jogador inicializado: '${playerName}' (ID: ${playerId}, tipo: ${participantType}) registrado na sessão '${this.sessionId}'.`,
					details: { playerId, playerName, participantType, teamId }
				},
				{
					type: LOG_OPERATION_TYPE.CARDS_INITIALIZED,
					message: `Cartela inicializada para '${playerName}' (${playerId}): 10 itens selecionados [${sortedSelectedIds.join(', ')}] e 10 posições fora da cartela (-1).`,
					details: {
						playerId,
						playerName,
						selectedCardIds: sortedSelectedIds,
						unselectedCardIds,
						cardStates: progress.cardStates
					}
				},
				{
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Documentos 'bingo/${this.sessionId}/results/${playerId}' e 'bingo/${this.sessionId}/scores/${playerId}' gravados (${progress.eventsMatchedSoFar}/${PLAYER_BOARD_SIZE} acertos validados).`,
					details: {
						updatedDocs: [
							`${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.RESULTS}/${playerId}`,
							`${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.SCORES}/${playerId}`
						],
						eventsMatchedSoFar: progress.eventsMatchedSoFar,
						matchedCardIds: progress.matchedCardIds
					}
				}
			];

			await this._recordLogs(logEntries);
			return { result: resultPayload, score: scorePayload };
		}

		const [sessionSnap, existingResultsSnap, existingSelfSnap] = await Promise.all([
			getDoc(this.sessionRef),
			enforceOriginality ? getDocs(this.resultsColRef) : Promise.resolve(null),
			enforceOriginality ? Promise.resolve(null) : getDoc(this.resultDocRef(playerId))
		]);

		if (!sessionSnap.exists()) {
			throw new Error(buildMissingSessionErrorMsg(this.sessionId));
		}

		const sessionDocData = sessionSnap.data();
		const currentStatus = sessionDocData.status;
		const existingDocs = existingResultsSnap
			? existingResultsSnap.docs.map((d) => d.data())
			: [];
		const existingSelf = enforceOriginality
			? existingDocs.find((p) => p.playerId === playerId)
			: existingSelfSnap?.exists()
				? existingSelfSnap.data()
				: undefined;

		if (enforceOriginality && participantType === PARTICIPANT_TYPE.INDIVIDUAL) {
			if (
				existingSelf &&
				isParticipantNameLocked(currentStatus) &&
				existingSelf.playerName !== playerName
			) {
				throw new Error(
					'O nome de participação não pode ser alterado após a sessão receber o estado "live".'
				);
			}

			const originality = validateParticipantNameOriginality(playerName, existingDocs, {
				excludePlayerId: playerId,
				includeRegisteredTeams: true
			});
			if (!originality.valid) {
				throw new Error(originality.error ?? ORIGINALITY_ERROR_MESSAGE);
			}
		}

		const occurringIds = sessionDocData.occurringEventIds ?? [];
		const effectiveMarkedIds = hasExplicitMarkedCards
			? cleanMarkedCardIds
			: (existingSelf?.markedCardIds ?? []);
		const rawPrevPremature = Array.isArray(prematureMarkedCardIds)
			? prematureMarkedCardIds
			: existingSelf
				? (existingSelf.prematureMarkedCardIds ?? existingSelf.ineffectiveMarkedCardIds)
				: [];
		const prevMarkedForPremature = Array.isArray(prematureMarkedCardIds)
			? effectiveMarkedIds
			: (existingSelf?.markedCardIds ?? []);
		const reconciledPrematureIds = reconcilePrematureMarkedCardIds({
			selectedCardIds: sortedSelectedIds,
			prevMarkedCardIds: prevMarkedForPremature,
			prevPrematureMarkedCardIds: rawPrevPremature,
			prevCardStates: existingSelf?.cardStates,
			nextMarkedCardIds: effectiveMarkedIds,
			occurringEventIds: occurringIds
		});
		const progress = computePlayerBoardProgress({
			selectedCardIds: sortedSelectedIds,
			markedCardIds: effectiveMarkedIds,
			prematureMarkedCardIds: reconciledPrematureIds,
			occurringEventIds: occurringIds
		});
		const nowMs = Date.now();
		const zeroEpochMs = resolveSessionZeroEpochMs(sessionDocData);
		const prevSelectedForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
			? sortedSelectedIds
			: Array.isArray(existingSelf?.selectedCardIds)
				? existingSelf.selectedCardIds
				: extractBoardSelectionFromStates(existingSelf?.cardStates ?? []).selectedCardIds;
		const prevMarkedForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
			? progress.markedInBoardIds
			: (existingSelf?.markedCardIds ?? []);
		const prevPrematureForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
			? progress.prematureMarkedCardIds
			: Array.isArray(existingSelf?.prematureMarkedCardIds)
				? existingSelf.prematureMarkedCardIds
				: [];
		const prevMarkingsForTiebreaker = Array.isArray(tiebreakerBoardMarkings)
			? tiebreakerBoardMarkings
			: (existingSelf?.tiebreakerBoardMarkings ?? []);
		const nextTiebreaker = computeNextTiebreakerBoardMarkings({
			prevSelectedCardIds: prevSelectedForTiebreaker,
			prevMarkedCardIds: prevMarkedForTiebreaker,
			prevPrematureMarkedCardIds: prevPrematureForTiebreaker,
			prevTiebreakerBoardMarkings: prevMarkingsForTiebreaker,
			nextSelectedCardIds: sortedSelectedIds,
			nextMarkedCardIds: progress.markedInBoardIds,
			nextPrematureMarkedCardIds: progress.prematureMarkedCardIds,
			occurringEventIds: occurringIds,
			zeroEpochMs,
			nowMs
		});
		const bingoClaimed =
			Boolean(existingSelf?.bingoClaimed) &&
			progress.boardLength === PLAYER_BOARD_SIZE &&
			progress.eventsMatchedSoFar === progress.boardLength;

		const timestamp = serverTimestamp();
		const batch = writeBatch(this.db);

		const resultPayload = {
			playerId,
			playerName,
			participantType,
			teamId: teamId ?? null,
			selectedCardIds: sortedSelectedIds,
			unselectedCardIds,
			markedCardIds: progress.markedInBoardIds,
			prematureMarkedCardIds: progress.prematureMarkedCardIds,
			cardStates: progress.cardStates,
			tiebreakerBoardMarkings: nextTiebreaker,
			bingoClaimed,
			credentials: credentials ?? existingSelf?.credentials ?? null,
			nameLocked: isParticipantNameLocked(currentStatus),
			updatedAt: timestamp
		};

		const scorePayload = {
			playerId,
			playerName,
			participantType,
			teamId: teamId ?? null,
			selectedCardIds: sortedSelectedIds,
			prematureMarkedCardIds: progress.prematureMarkedCardIds,
			eventsMatchedSoFar: progress.eventsMatchedSoFar,
			matchedCardIds: progress.matchedCardIds,
			tiebreakerBoardMarkings: nextTiebreaker,
			bingoClaimed,
			updatedAt: timestamp
		};

		batch.set(this.resultDocRef(playerId), resultPayload);
		batch.set(this.scoreDocRef(playerId), scorePayload);

		const logEntries = [
			{
				type: LOG_OPERATION_TYPE.PLAYER_INITIALIZED,
				message: `Jogador inicializado: '${playerName}' (ID: ${playerId}, tipo: ${participantType}) registrado na sessão '${this.sessionId}'.`,
				details: { playerId, playerName, participantType, teamId }
			},
			{
				type: LOG_OPERATION_TYPE.CARDS_INITIALIZED,
				message: `Cartela inicializada para '${playerName}' (${playerId}): 10 itens selecionados [${sortedSelectedIds.join(', ')}] e 10 posições fora da cartela (-1).`,
				details: {
					playerId,
					playerName,
					selectedCardIds: sortedSelectedIds,
					unselectedCardIds,
					cardStates: progress.cardStates
				}
			},
			{
				type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
				message: `Documentos 'bingo/${this.sessionId}/results/${playerId}' e 'bingo/${this.sessionId}/scores/${playerId}' gravados (${progress.eventsMatchedSoFar}/${PLAYER_BOARD_SIZE} acertos validados).`,
				details: {
					updatedDocs: [
						`${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.RESULTS}/${playerId}`,
						`${BINGO_COLLECTION}/${this.sessionId}/${SUBCOLLECTIONS.SCORES}/${playerId}`
					],
					eventsMatchedSoFar: progress.eventsMatchedSoFar,
					matchedCardIds: progress.matchedCardIds
				}
			}
		];

		await this._recordLogs(logEntries, batch, timestamp);
		await batch.commit();
		return { result: resultPayload, score: scorePayload };
	}

	/**
	 * Atualiza a seleção das 10 cartas da cartela de um participante já cadastrado
	 * (permitido enquanto a sessão ainda não entrou em `'live'` ou `'finished'`).
	 *
	 * @param {object} params
	 * @param {string} params.playerId
	 * @param {number[]} params.selectedCardIds
	 */
	async updatePlayerBoard({ playerId, selectedCardIds }) {
		if (this.useLocalFallback) {
			const existence = peekLocalSessionStore(this.sessionId);
			if (!existence.exists) {
				throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'a cartela'));
			}
			const store = getOrCreateLocalSessionStore(this.sessionId);
			const existing = store.results.get(playerId);
			if (!existing) {
				throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
			}
			if (isParticipantNameLocked(store.session?.status)) {
				throw new Error(
					'A montagem da cartela não pode ser alterada após a sessão atingir o estado "live".'
				);
			}
			return this.initPlayer({
				playerId,
				playerName: existing.playerName,
				selectedCardIds,
				participantType: existing.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL,
				teamId: existing.teamId ?? null,
				markedCardIds: existing.markedCardIds ?? [],
				prematureMarkedCardIds: existing.prematureMarkedCardIds,
				credentials: existing.credentials ?? null
			});
		}

		const [sessionSnap, playerSnap] = await Promise.all([
			getDoc(this.sessionRef),
			getDoc(this.resultDocRef(playerId))
		]);

		if (!sessionSnap.exists()) {
			throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'a cartela'));
		}

		if (!playerSnap.exists()) {
			throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
		}

		const status = sessionSnap.data().status;
		if (isParticipantNameLocked(status)) {
			throw new Error(
				'A montagem da cartela não pode ser alterada após a sessão atingir o estado "live".'
			);
		}

		const existing = playerSnap.data();
		return this.initPlayer({
			playerId,
			playerName: existing.playerName,
			selectedCardIds,
			participantType: existing.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL,
			teamId: existing.teamId ?? null,
			markedCardIds: existing.markedCardIds ?? [],
			prematureMarkedCardIds: existing.prematureMarkedCardIds,
			credentials: existing.credentials ?? null
		});
	}

	/**
	 * Atualiza as marcações manuais (`markedCardIds`) da cartela de um participante,
	 * sincronizando `cardStates` e `scores/{playerId}` e encerrando a sessão caso esta
	 * marcação represente a reivindicação do último acerto pendente da cartela ("Bingo!").
	 *
	 * @param {object} params
	 * @param {string} params.playerId
	 * @param {number[]} params.markedCardIds
	 */
	async updatePlayerMarkedCards({ playerId, markedCardIds }) {
		if (!Array.isArray(markedCardIds)) {
			throw new TypeError('markedCardIds deve ser um array de IDs de cartas.');
		}

		const cleanMarked = Array.from(
			new Set(
				markedCardIds.filter(
					(id) => Number.isInteger(id) && id >= 0 && id < TOTAL_BINGO_CARDS
				)
			)
		).sort((a, b) => a - b);

		if (this.useLocalFallback) {
			const existence = peekLocalSessionStore(this.sessionId);
			if (!existence.exists) {
				throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'marcações'));
			}
			const store = getOrCreateLocalSessionStore(this.sessionId);
			const normalizedStatus =
				normalizeSessionStatus(store.session?.status) ?? store.session?.status;
			if (normalizedStatus === SESSION_STATUS.FINISHED) {
				throw new Error(
					'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").'
				);
			}
			const existing = store.results.get(playerId);
			if (!existing) {
				throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
			}

			const occurringIds = store.session?.occurringEventIds ?? [];
			const selectedForExisting =
				Array.isArray(existing.cardStates) && existing.cardStates.length === TOTAL_BINGO_CARDS
					? extractBoardSelectionFromStates(existing.cardStates).selectedCardIds
					: (existing.selectedCardIds ?? []);
			const prevPrematureIds = reconcilePrematureMarkedCardIds({
				selectedCardIds: selectedForExisting,
				prevMarkedCardIds: existing.markedCardIds ?? [],
				prevPrematureMarkedCardIds:
					existing.prematureMarkedCardIds ?? existing.ineffectiveMarkedCardIds,
				prevCardStates: existing.cardStates,
				nextMarkedCardIds: existing.markedCardIds ?? [],
				occurringEventIds: occurringIds
			});
			const prevProgress = computePlayerBoardProgress({
				cardStates: existing.cardStates,
				selectedCardIds: existing.selectedCardIds,
				markedCardIds: existing.markedCardIds ?? [],
				prematureMarkedCardIds: prevPrematureIds,
				occurringEventIds: occurringIds
			});
			const nextPrematureIds = reconcilePrematureMarkedCardIds({
				selectedCardIds: prevProgress.selectedCardIds,
				prevMarkedCardIds: prevProgress.markedInBoardIds,
				prevPrematureMarkedCardIds: prevProgress.prematureMarkedCardIds,
				prevCardStates: existing.cardStates,
				nextMarkedCardIds: cleanMarked,
				occurringEventIds: occurringIds
			});
			const nextProgress = computePlayerBoardProgress({
				cardStates: existing.cardStates,
				selectedCardIds: existing.selectedCardIds,
				markedCardIds: cleanMarked,
				prematureMarkedCardIds: nextPrematureIds,
				occurringEventIds: occurringIds
			});

			const filledBoardLength = nextProgress.boardLength;
			const isBingoClaim =
				normalizedStatus === SESSION_STATUS.LIVE &&
				filledBoardLength === PLAYER_BOARD_SIZE &&
				prevProgress.eventsMatchedSoFar === filledBoardLength - 1 &&
				nextProgress.eventsMatchedSoFar === filledBoardLength;
			const nextBingoClaimed =
				isBingoClaim ||
				(Boolean(existing.bingoClaimed) &&
					filledBoardLength === PLAYER_BOARD_SIZE &&
					nextProgress.eventsMatchedSoFar === filledBoardLength);
			const nextStatus = isBingoClaim ? SESSION_STATUS.FINISHED : normalizedStatus;

			const playerName = existing.playerName ?? playerId;
			const participantType = existing.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL;
			const teamId = existing.teamId ?? null;
			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();
			const nextTiebreaker = computeNextTiebreakerBoardMarkings({
				prevSelectedCardIds: prevProgress.selectedCardIds,
				prevMarkedCardIds: prevProgress.markedInBoardIds,
				prevPrematureMarkedCardIds: prevProgress.prematureMarkedCardIds,
				prevTiebreakerBoardMarkings: existing.tiebreakerBoardMarkings,
				nextSelectedCardIds: nextProgress.selectedCardIds,
				nextMarkedCardIds: nextProgress.markedInBoardIds,
				nextPrematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
				occurringEventIds: occurringIds,
				zeroEpochMs: resolveSessionZeroEpochMs(store.session),
				nowMs
			});

			const updated = {
				...existing,
				selectedCardIds: nextProgress.selectedCardIds,
				markedCardIds: nextProgress.markedInBoardIds,
				prematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
				cardStates: nextProgress.cardStates,
				tiebreakerBoardMarkings: nextTiebreaker,
				bingoClaimed: nextBingoClaimed,
				updatedAt: nowIso
			};
			store.results.set(playerId, updated);
			store.scores.set(playerId, {
				playerId,
				playerName,
				participantType,
				teamId,
				selectedCardIds: nextProgress.selectedCardIds,
				prematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
				eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
				matchedCardIds: nextProgress.matchedCardIds,
				tiebreakerBoardMarkings: nextTiebreaker,
				bingoClaimed: nextBingoClaimed,
				updatedAt: nowIso
			});

			const logEntries = [];
			if (isBingoClaim && store.session) {
				store.session = {
					...store.session,
					status: SESSION_STATUS.FINISHED,
					updatedAt: nowIso
				};
				logEntries.push(
					{
						type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
						message: `Marcação final registrada em 'bingo/${this.sessionId}/results/${playerId}' e 'scores/${playerId}': ${nextProgress.eventsMatchedSoFar}/${filledBoardLength} acertos validados.`,
						details: {
							playerId,
							playerName,
							eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
							matchedCardIds: nextProgress.matchedCardIds,
							bingoClaimed: true,
							status: SESSION_STATUS.FINISHED
						}
					},
					{
						type: LOG_OPERATION_TYPE.BOARD_COMPLETED,
						message: `Bingo reivindicado! '${playerName}' (${playerId}) marcou o último acerto e fechou a cartela (${filledBoardLength}/${filledBoardLength}).`,
						details: {
							winners: [
								{
									playerId,
									playerName,
									eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
									matchedCardIds: nextProgress.matchedCardIds,
									bingoClaimed: true
								}
							]
						}
					},
					{
						type: LOG_OPERATION_TYPE.SESSION_FINISHED,
						message: `Encerramento de sessão: 'bingo/${this.sessionId}' finalizada após reivindicação de Bingo por '${playerName}'.`,
						details: {
							reason: 'bingo_claimed',
							status: SESSION_STATUS.FINISHED,
							playerId,
							playerName
						}
					}
				);
			} else if (prevProgress.eventsMatchedSoFar !== nextProgress.eventsMatchedSoFar) {
				logEntries.push({
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Pontuação atualizada para '${playerName}' (${playerId}): ${nextProgress.eventsMatchedSoFar}/${filledBoardLength} acerto(s) validado(s).`,
					details: {
						playerId,
						playerName,
						eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
						matchedCardIds: nextProgress.matchedCardIds
					}
				});
			}

			if (logEntries.length > 0) {
				await this._recordLogs(logEntries);
			} else {
				persistLocalSessionStore(this.sessionId);
			}

			return {
				...updated,
				eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
				matchedCardIds: nextProgress.matchedCardIds,
				sessionStatus: nextStatus
			};
		}

		const [sessionSnap, playerSnap] = await Promise.all([
			getDoc(this.sessionRef),
			getDoc(this.resultDocRef(playerId))
		]);
		if (!sessionSnap.exists()) {
			throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'marcações'));
		}
		const sessionData = sessionSnap.data() ?? {};
		const normalizedStatus = normalizeSessionStatus(sessionData.status) ?? sessionData.status;
		if (normalizedStatus === SESSION_STATUS.FINISHED) {
			throw new Error(
				'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").'
			);
		}
		if (!playerSnap.exists()) {
			throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
		}

		const existing = playerSnap.data();
		const occurringIds = sessionData.occurringEventIds ?? [];
		const selectedForExisting =
			Array.isArray(existing.cardStates) && existing.cardStates.length === TOTAL_BINGO_CARDS
				? extractBoardSelectionFromStates(existing.cardStates).selectedCardIds
				: (existing.selectedCardIds ?? []);
		const prevPrematureIds = reconcilePrematureMarkedCardIds({
			selectedCardIds: selectedForExisting,
			prevMarkedCardIds: existing.markedCardIds ?? [],
			prevPrematureMarkedCardIds:
				existing.prematureMarkedCardIds ?? existing.ineffectiveMarkedCardIds,
			prevCardStates: existing.cardStates,
			nextMarkedCardIds: existing.markedCardIds ?? [],
			occurringEventIds: occurringIds
		});
		const prevProgress = computePlayerBoardProgress({
			cardStates: existing.cardStates,
			selectedCardIds: existing.selectedCardIds,
			markedCardIds: existing.markedCardIds ?? [],
			prematureMarkedCardIds: prevPrematureIds,
			occurringEventIds: occurringIds
		});
		const nextPrematureIds = reconcilePrematureMarkedCardIds({
			selectedCardIds: prevProgress.selectedCardIds,
			prevMarkedCardIds: prevProgress.markedInBoardIds,
			prevPrematureMarkedCardIds: prevProgress.prematureMarkedCardIds,
			prevCardStates: existing.cardStates,
			nextMarkedCardIds: cleanMarked,
			occurringEventIds: occurringIds
		});
		const nextProgress = computePlayerBoardProgress({
			cardStates: existing.cardStates,
			selectedCardIds: existing.selectedCardIds,
			markedCardIds: cleanMarked,
			prematureMarkedCardIds: nextPrematureIds,
			occurringEventIds: occurringIds
		});

		const filledBoardLength = nextProgress.boardLength;
		const isBingoClaim =
			normalizedStatus === SESSION_STATUS.LIVE &&
			filledBoardLength === PLAYER_BOARD_SIZE &&
			prevProgress.eventsMatchedSoFar === filledBoardLength - 1 &&
			nextProgress.eventsMatchedSoFar === filledBoardLength;
		const nextBingoClaimed =
			isBingoClaim ||
			(Boolean(existing.bingoClaimed) &&
				filledBoardLength === PLAYER_BOARD_SIZE &&
				nextProgress.eventsMatchedSoFar === filledBoardLength);
		const nextStatus = isBingoClaim ? SESSION_STATUS.FINISHED : normalizedStatus;

		const playerName = existing.playerName ?? playerId;
		const participantType = existing.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL;
		const teamId = existing.teamId ?? null;

		const nowMs = Date.now();
		const nextTiebreaker = computeNextTiebreakerBoardMarkings({
			prevSelectedCardIds: prevProgress.selectedCardIds,
			prevMarkedCardIds: prevProgress.markedInBoardIds,
			prevPrematureMarkedCardIds: prevProgress.prematureMarkedCardIds,
			prevTiebreakerBoardMarkings: existing.tiebreakerBoardMarkings,
			nextSelectedCardIds: nextProgress.selectedCardIds,
			nextMarkedCardIds: nextProgress.markedInBoardIds,
			nextPrematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
			occurringEventIds: occurringIds,
			zeroEpochMs: resolveSessionZeroEpochMs(sessionData),
			nowMs
		});

		const timestamp = serverTimestamp();
		const batch = writeBatch(this.db);

		batch.update(this.resultDocRef(playerId), {
			selectedCardIds: nextProgress.selectedCardIds,
			markedCardIds: nextProgress.markedInBoardIds,
			prematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
			cardStates: nextProgress.cardStates,
			tiebreakerBoardMarkings: nextTiebreaker,
			bingoClaimed: nextBingoClaimed,
			updatedAt: timestamp
		});
		batch.set(
			this.scoreDocRef(playerId),
			{
				playerId,
				playerName,
				participantType,
				teamId,
				selectedCardIds: nextProgress.selectedCardIds,
				prematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
				eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
				matchedCardIds: nextProgress.matchedCardIds,
				tiebreakerBoardMarkings: nextTiebreaker,
				bingoClaimed: nextBingoClaimed,
				updatedAt: timestamp
			},
			{ merge: true }
		);

		const logEntries = [];
		if (isBingoClaim) {
			batch.update(this.sessionRef, {
				status: SESSION_STATUS.FINISHED,
				updatedAt: timestamp
			});
			logEntries.push(
				{
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Marcação final registrada em 'bingo/${this.sessionId}/results/${playerId}' e 'scores/${playerId}': ${nextProgress.eventsMatchedSoFar}/${filledBoardLength} acertos validados.`,
					details: {
						playerId,
						playerName,
						eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
						matchedCardIds: nextProgress.matchedCardIds,
						bingoClaimed: true,
						status: SESSION_STATUS.FINISHED
					}
				},
				{
					type: LOG_OPERATION_TYPE.BOARD_COMPLETED,
					message: `Bingo reivindicado! '${playerName}' (${playerId}) marcou o último acerto e fechou a cartela (${filledBoardLength}/${filledBoardLength}).`,
					details: {
						winners: [
							{
								playerId,
								playerName,
								eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
								matchedCardIds: nextProgress.matchedCardIds,
								bingoClaimed: true
							}
						]
					}
				},
				{
					type: LOG_OPERATION_TYPE.SESSION_FINISHED,
					message: `Encerramento de sessão: 'bingo/${this.sessionId}' finalizada após reivindicação de Bingo por '${playerName}'.`,
					details: {
						reason: 'bingo_claimed',
						status: SESSION_STATUS.FINISHED,
						playerId,
						playerName
					}
				}
			);
		} else if (prevProgress.eventsMatchedSoFar !== nextProgress.eventsMatchedSoFar) {
			logEntries.push({
				type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
				message: `Pontuação atualizada para '${playerName}' (${playerId}): ${nextProgress.eventsMatchedSoFar}/${filledBoardLength} acerto(s) validado(s).`,
				details: {
					playerId,
					playerName,
					eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
					matchedCardIds: nextProgress.matchedCardIds
				}
			});
		}

		if (logEntries.length > 0) {
			await this._recordLogs(logEntries, batch, timestamp);
		}
		await batch.commit();

		return {
			...existing,
			selectedCardIds: nextProgress.selectedCardIds,
			markedCardIds: nextProgress.markedInBoardIds,
			prematureMarkedCardIds: nextProgress.prematureMarkedCardIds,
			cardStates: nextProgress.cardStates,
			tiebreakerBoardMarkings: nextTiebreaker,
			bingoClaimed: nextBingoClaimed,
			eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
			matchedCardIds: nextProgress.matchedCardIds,
			sessionStatus: nextStatus,
			updatedAt: timestamp
		};
	}

	/**
	 * Alterna a marcação manual de uma carta específica (`cardId`) para o participante
	 * (bloqueado após o encerramento da sessão — status `'finished'`).
	 *
	 * @param {object} params
	 * @param {string} params.playerId
	 * @param {number} params.cardId
	 */
	async togglePlayerCardMark({ playerId, cardId }) {
		if (!Number.isInteger(cardId) || cardId < 0 || cardId >= TOTAL_BINGO_CARDS) {
			throw new RangeError(`cardId inválido: ${cardId}.`);
		}

		let currentMarked = [];
		if (this.useLocalFallback) {
			const existence = peekLocalSessionStore(this.sessionId);
			if (!existence.exists) {
				throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'marcações'));
			}
			const store = getOrCreateLocalSessionStore(this.sessionId);
			if (normalizeSessionStatus(store.session?.status) === SESSION_STATUS.FINISHED) {
				throw new Error(
					'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").'
				);
			}
			const existing = store.results.get(playerId);
			if (!existing) {
				throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
			}
			currentMarked = Array.isArray(existing.markedCardIds) ? existing.markedCardIds : [];
		} else {
			const [sessionSnap, playerSnap] = await Promise.all([
				getDoc(this.sessionRef),
				getDoc(this.resultDocRef(playerId))
			]);
			if (!sessionSnap.exists()) {
				throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'marcações'));
			}
			if (normalizeSessionStatus(sessionSnap.data()?.status) === SESSION_STATUS.FINISHED) {
				throw new Error(
					'Não é possível marcar cartas da cartela após o encerramento da sessão ("finished").'
				);
			}
			if (!playerSnap.exists()) {
				throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
			}
			currentMarked = Array.isArray(playerSnap.data().markedCardIds)
				? playerSnap.data().markedCardIds
				: [];
		}

		const markedSet = new Set(currentMarked);
		if (markedSet.has(cardId)) {
			markedSet.delete(cardId);
		} else {
			markedSet.add(cardId);
		}

		return this.updatePlayerMarkedCards({
			playerId,
			markedCardIds: Array.from(markedSet)
		});
	}

	/**
	 * Atualiza o nome de participação do jogador antes de a sessão atingir o estado `'live'`.
	 * Caso a sessão já esteja em `'live'` ou `'finished'`, lança erro (CHECKPOINT 4f).
	 *
	 * @param {object} params
	 * @param {string} params.playerId
	 * @param {string} params.playerName
	 * @param {'team' | 'individual'} [params.participantType]
	 * @param {string | null} [params.teamId]
	 * @param {object | null} [params.credentials]
	 */
	/**
	 * Atualiza o nome de participação do jogador antes de a sessão atingir o estado `'live'`.
	 * Caso a sessão já esteja em `'live'` ou `'finished'`, lança erro (CHECKPOINT 4f).
	 * Para participantes individuais (CHECKPOINT 4.3), efetiva a alteração somente se
	 * `chkIndivEntryDiff(oldIndivName, newIndivName)` retornar exclusivamente `'id'` e `'name'`.
	 *
	 * @param {object} params
	 * @param {string} params.playerId
	 * @param {string | null} [params.newPlayerId=null]
	 * @param {string} params.playerName
	 * @param {'team' | 'individual'} [params.participantType]
	 * @param {string | null} [params.teamId]
	 * @param {object | null} [params.credentials]
	 */
	async updatePlayerName({
		playerId,
		newPlayerId = null,
		playerName,
		participantType,
		teamId = null,
		credentials = null
	}) {
		const cleanName = typeof playerName === 'string' ? playerName.trim() : '';
		if (!cleanName) {
			throw new Error('Informe um nome de participação válido.');
		}

		const targetPlayerId =
			typeof newPlayerId === 'string' && newPlayerId.trim()
				? newPlayerId.trim()
				: playerId;

		if (this.useLocalFallback) {
			const existence = peekLocalSessionStore(this.sessionId);
			if (!existence.exists) {
				throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'o nome de participação'));
			}
			const store = getOrCreateLocalSessionStore(this.sessionId);
			const existing = store.results.get(playerId);
			if (!existing) {
				throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
			}

			if (isParticipantNameLocked(store.session?.status)) {
				throw new Error(
					'O nome de participação individual/da equipe não pode ser alterado após a sessão receber o estado "live".'
				);
			}

			const nextType = participantType ?? existing.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL;
			if (nextType === PARTICIPANT_TYPE.TEAM) {
				const teamAvailability = validateTournamentTeamAvailability(
					{ selectedTeamId: teamId, participantName: cleanName },
					Array.from(store.results.values())
				);
				if (!teamAvailability.valid) {
					throw new Error(
						teamAvailability.error ?? TEAM_ALREADY_REGISTERED_ERROR_MESSAGE
					);
				}
			} else if (nextType === PARTICIPANT_TYPE.INDIVIDUAL) {
				const diffKeys = chkIndivEntryDiff(existing.playerName, cleanName);
				if (!isValidIndivEntryDiff(diffKeys)) {
					throw new Error(
						'O novo nome de participação avulsa deve ser diferente do atual (diferença exclusiva em id e name).'
					);
				}

				const originality = validateParticipantNameOriginality(
					cleanName,
					Array.from(store.results.values()),
					{ excludePlayerId: playerId, includeRegisteredTeams: true }
				);
				if (!originality.valid) {
					throw new Error(originality.error ?? ORIGINALITY_ERROR_MESSAGE);
				}
			}

			const nowIso = new Date().toISOString();
			const updatedResult = {
				...existing,
				playerId: targetPlayerId,
				playerName: cleanName,
				participantType: nextType,
				teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null,
				credentials: credentials ?? existing.credentials ?? null,
				updatedAt: nowIso
			};

			if (targetPlayerId !== playerId) {
				store.results.delete(playerId);
			}
			store.results.set(targetPlayerId, updatedResult);

			const existingScore = store.scores.get(playerId);
			if (existingScore) {
				if (targetPlayerId !== playerId) {
					store.scores.delete(playerId);
				}
				store.scores.set(targetPlayerId, {
					...existingScore,
					playerId: targetPlayerId,
					playerName: cleanName,
					participantType: nextType,
					teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null,
					updatedAt: nowIso
				});
			}

			persistLocalSessionStore(this.sessionId);
			return updatedResult;
		}

		const [sessionSnap, resultsSnap, oldScoreSnap] = await Promise.all([
			getDoc(this.sessionRef),
			getDocs(this.resultsColRef),
			getDoc(this.scoreDocRef(playerId))
		]);

		if (!sessionSnap.exists()) {
			throw new Error(buildMissingSessionErrorMsg(this.sessionId, 'o nome de participação'));
		}

		const status = sessionSnap.data().status;
		if (isParticipantNameLocked(status)) {
			throw new Error(
				'O nome de participação individual/da equipe não pode ser alterado após a sessão receber o estado "live".'
			);
		}

		const allResults = resultsSnap.docs.map((d) => d.data());
		const existing = allResults.find((r) => r.playerId === playerId);
		if (!existing) {
			throw new Error(`Participante '${playerId}' não encontrado na sessão '${this.sessionId}'.`);
		}

		const nextType = participantType ?? existing.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL;
		if (nextType === PARTICIPANT_TYPE.TEAM) {
			const teamAvailability = validateTournamentTeamAvailability(
				{ selectedTeamId: teamId, participantName: cleanName },
				allResults
			);
			if (!teamAvailability.valid) {
				throw new Error(
					teamAvailability.error ?? TEAM_ALREADY_REGISTERED_ERROR_MESSAGE
				);
			}
		} else if (nextType === PARTICIPANT_TYPE.INDIVIDUAL) {
			const diffKeys = chkIndivEntryDiff(existing.playerName, cleanName);
			if (!isValidIndivEntryDiff(diffKeys)) {
				throw new Error(
					'O novo nome de participação avulsa deve ser diferente do atual (diferença exclusiva em id e name).'
				);
			}

			const originality = validateParticipantNameOriginality(cleanName, allResults, {
				excludePlayerId: playerId,
				includeRegisteredTeams: true
			});
			if (!originality.valid) {
				throw new Error(originality.error ?? ORIGINALITY_ERROR_MESSAGE);
			}
		}

		const timestamp = serverTimestamp();
		const batch = writeBatch(this.db);

		if (targetPlayerId !== playerId) {
			batch.delete(this.resultDocRef(playerId));
			batch.set(this.resultDocRef(targetPlayerId), {
				...existing,
				playerId: targetPlayerId,
				playerName: cleanName,
				participantType: nextType,
				teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null,
				...(credentials ? { credentials } : {}),
				updatedAt: timestamp
			});

			const existingScoreData = oldScoreSnap.exists()
				? oldScoreSnap.data()
				: {
					eventsMatchedSoFar: 0,
					matchedCardIds: []
				};
			batch.delete(this.scoreDocRef(playerId));
			batch.set(this.scoreDocRef(targetPlayerId), {
				...existingScoreData,
				playerId: targetPlayerId,
				playerName: cleanName,
				participantType: nextType,
				teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null,
				updatedAt: timestamp
			});
		} else {
			batch.update(this.resultDocRef(playerId), {
				playerName: cleanName,
				participantType: nextType,
				teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null,
				...(credentials ? { credentials } : {}),
				updatedAt: timestamp
			});

			batch.update(this.scoreDocRef(playerId), {
				playerName: cleanName,
				participantType: nextType,
				teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null,
				updatedAt: timestamp
			});
		}

		await batch.commit();
		return {
			...existing,
			playerId: targetPlayerId,
			playerName: cleanName,
			participantType: nextType,
			teamId: nextType === PARTICIPANT_TYPE.TEAM ? teamId : null
		};
	}

	/**
	 * Constrói a visão situacional completa da cartela de um participante conectado (CHECKPOINT 4e):
	 * - Cards escolhidos (10) e cards não selecionados (10)
	 * - Cards marcados pelo participante (`markedCardIds`) e não marcados
	 * - Quais cards marcados e não marcados se concretizaram (`occurringEventIds`)
	 *
	 * @param {string} playerId
	 */
	async getPlayerBoardView(playerId) {
		const snap = await this.getSessionSnapshot();
		const playerResult = snap.results.find((r) => r.playerId === playerId);
		if (!playerResult) return null;

		const occurringIds = snap.session?.occurringEventIds ?? [];
		const occurringSet = new Set(occurringIds);
		const { selectedCardIds, unselectedCardIds } = extractBoardSelectionFromStates(
			playerResult.cardStates ?? []
		);
		const reconciledPrematureIds = reconcilePrematureMarkedCardIds({
			selectedCardIds,
			prevMarkedCardIds: playerResult.markedCardIds ?? [],
			prevPrematureMarkedCardIds:
				playerResult.prematureMarkedCardIds ?? playerResult.ineffectiveMarkedCardIds,
			prevCardStates: playerResult.cardStates,
			nextMarkedCardIds: playerResult.markedCardIds ?? [],
			occurringEventIds: occurringIds
		});
		const progress = computePlayerBoardProgress({
			cardStates: playerResult.cardStates,
			selectedCardIds,
			markedCardIds: playerResult.markedCardIds ?? [],
			prematureMarkedCardIds: reconciledPrematureIds,
			occurringEventIds: occurringIds
		});
		const markedSet = new Set(progress.markedInBoardIds);
		const prematureSet = new Set(progress.prematureMarkedCardIds);
		const selectedSet = new Set(selectedCardIds);
		const tiebreakerBoardMarkings = normalizeTiebreakerBoardMarkings(
			playerResult.tiebreakerBoardMarkings,
			PLAYER_BOARD_SIZE
		);
		const slotByCardId = new Map(selectedCardIds.map((id, idx) => [id, idx]));

		const cardsDetailed = snap.cards.map((card) => {
			const isSelected = selectedSet.has(card.id);
			const isMarked = markedSet.has(card.id);
			const hasOccurred = occurringSet.has(card.id);
			const isPrematureMark = isSelected && isMarked && prematureSet.has(card.id);
			const isEffectiveMark = isSelected && isMarked && hasOccurred && !isPrematureMark;
			const boardSlotIndex = slotByCardId.has(card.id) ? slotByCardId.get(card.id) : null;
			const markingEpochMs =
				boardSlotIndex !== null && isEffectiveMark
					? (tiebreakerBoardMarkings[boardSlotIndex] ?? null)
					: null;
			const cardState = progress.cardStates[card.id] ?? CARD_STATE.NOT_IN_BOARD;

			let situationalCategory = 'unselected_not_occurred';
			if (isSelected) {
				if (isEffectiveMark) situationalCategory = 'marked_and_occurred';
				else if (isMarked && hasOccurred && isPrematureMark)
					situationalCategory = 'premature_marked_and_occurred';
				else if (isMarked && !hasOccurred) situationalCategory = 'marked_not_occurred';
				else if (!isMarked && hasOccurred) situationalCategory = 'unmarked_and_occurred';
				else situationalCategory = 'unmarked_not_occurred';
			} else if (hasOccurred) {
				situationalCategory = 'unselected_and_occurred';
			}

			return {
				...card,
				isSelected,
				isMarked,
				isPrematureMark,
				isEffectiveMark,
				hasOccurred,
				boardSlotIndex,
				markingEpochMs,
				cardState,
				situationalCategory
			};
		});

		const chosenCards = cardsDetailed.filter((c) => c.isSelected);
		const unselectedCards = cardsDetailed.filter((c) => !c.isSelected);

		const markedAndOccurredCardIds = chosenCards
			.filter((c) => c.isEffectiveMark)
			.map((c) => c.id);
		const prematureMarkedAndOccurredCardIds = chosenCards
			.filter((c) => c.isMarked && c.hasOccurred && c.isPrematureMark)
			.map((c) => c.id);

		return {
			sessionId: snap.sessionId,
			sessionStatus: normalizeSessionStatus(snap.session?.status),
			dbInitializedAtMs: resolveSessionZeroEpochMs(snap.session) || null,
			playerId: playerResult.playerId,
			playerName: playerResult.playerName,
			participantType: playerResult.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL,
			teamId: playerResult.teamId ?? null,
			bingoClaimed: Boolean(playerResult.bingoClaimed),
			eventsMatchedSoFar: markedAndOccurredCardIds.length,
			nameLocked: isParticipantNameLocked(snap.session?.status),
			selectedCardIds,
			unselectedCardIds,
			markedCardIds: progress.markedInBoardIds,
			prematureMarkedCardIds: progress.prematureMarkedCardIds,
			ineffectiveMarkedCardIds: progress.prematureMarkedCardIds,
			tiebreakerBoardMarkings,
			occurringEventIds: Array.from(occurringSet).sort((a, b) => a - b),
			chosenCards,
			unselectedCards,
			markedAndOccurredCardIds,
			prematureMarkedAndOccurredCardIds,
			markedAndNotOccurredCardIds: chosenCards
				.filter((c) => c.isMarked && !c.hasOccurred)
				.map((c) => c.id),
			unmarkedAndOccurredCardIds: chosenCards
				.filter((c) => !c.isMarked && c.hasOccurred)
				.map((c) => c.id),
			unmarkedAndNotOccurredCardIds: chosenCards
				.filter((c) => !c.isMarked && !c.hasOccurred)
				.map((c) => c.id),
			unselectedAndOccurredCardIds: unselectedCards
				.filter((c) => c.hasOccurred)
				.map((c) => c.id)
		};
	}

	/**
	 * Atualiza explicitamente o status da sessão (`'created'`, `'lobby'`, `'live'` ou `'finished'`).
	 *
	 * @param {'created' | 'lobby' | 'live' | 'finished'} status
	 * @param {{ reason?: string }} [meta]
	 */
	async updateSessionStatus(status, meta = {}) {
		const normalizedStatus = normalizeSessionStatus(status);
		if (!normalizedStatus) {
			throw new RangeError(
				`Status de sessão inválido: '${status}'. Esperado um de: created, lobby, live, finished.`
			);
		}

		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			if (!store.session) {
				throw new Error(`Sessão '${this.sessionId}' não encontrada. Chame init() antes.`);
			}

			const previousStatus = store.session.status;
			const nowIso = new Date().toISOString();
			store.session = {
				...store.session,
				status: normalizedStatus,
				updatedAt: nowIso
			};

			if (isParticipantNameLocked(normalizedStatus)) {
				for (const [pId, pData] of store.results.entries()) {
					store.results.set(pId, {
						...pData,
						nameLocked: true,
						...(normalizedStatus !== SESSION_STATUS.FINISHED
							? { bingoClaimed: false }
							: {})
					});
				}
			} else {
				for (const [pId, pData] of store.results.entries()) {
					store.results.set(pId, {
						...pData,
						bingoClaimed: false
					});
				}
			}
			if (normalizedStatus !== SESSION_STATUS.FINISHED) {
				for (const [pId, sData] of store.scores.entries()) {
					store.scores.set(pId, {
						...sData,
						bingoClaimed: false
					});
				}
			}

			const logEntries = [];
			if (normalizedStatus === SESSION_STATUS.LIVE) {
				logEntries.push({
					type: LOG_OPERATION_TYPE.SESSION_STARTED,
					message: `Sessão '${this.sessionId}' iniciada manualmente pelo administrador (status: '${previousStatus}' → '${normalizedStatus}').`,
					details: { previousStatus, status: normalizedStatus, reason: meta.reason ?? 'manual_admin' }
				});
			} else if (normalizedStatus === SESSION_STATUS.FINISHED) {
				logEntries.push({
					type: LOG_OPERATION_TYPE.SESSION_FINISHED,
					message: `Encerramento de sessão: torneio '${this.sessionId}' encerrado manualmente pelo administrador (status: '${previousStatus}' → '${normalizedStatus}').`,
					details: { previousStatus, status: normalizedStatus, reason: meta.reason ?? 'manual_admin' }
				});
			}

			logEntries.push({
				type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
				message: `Documento 'bingo/${this.sessionId}' atualizado (status: '${previousStatus}' → '${normalizedStatus}').`,
				details: {
					updatedDocs: [`${BINGO_COLLECTION}/${this.sessionId}`],
					previousStatus,
					status: normalizedStatus
				}
			});

			await this._recordLogs(logEntries);
			return { sessionId: this.sessionId, status: normalizedStatus };
		}

		const sessionSnap = await getDoc(this.sessionRef);
		if (!sessionSnap.exists()) {
			throw new Error(`Sessão '${this.sessionId}' não encontrada. Chame init() antes.`);
		}

		const previousStatus = sessionSnap.data().status;
		const timestamp = serverTimestamp();
		await updateDoc(this.sessionRef, {
			status: normalizedStatus,
			updatedAt: timestamp
		});

		const logEntries = [];
		if (normalizedStatus === SESSION_STATUS.LIVE) {
			logEntries.push({
				type: LOG_OPERATION_TYPE.SESSION_STARTED,
				message: `Sessão '${this.sessionId}' iniciada manualmente pelo administrador (status: '${previousStatus}' → '${normalizedStatus}').`,
				details: { previousStatus, status: normalizedStatus, reason: meta.reason ?? 'manual_admin' }
			});
		} else if (normalizedStatus === SESSION_STATUS.FINISHED) {
			logEntries.push({
				type: LOG_OPERATION_TYPE.SESSION_FINISHED,
				message: `Encerramento de sessão: torneio '${this.sessionId}' encerrado manualmente pelo administrador (status: '${previousStatus}' → '${normalizedStatus}').`,
				details: { previousStatus, status: normalizedStatus, reason: meta.reason ?? 'manual_admin' }
			});
		}

		logEntries.push({
			type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
			message: `Documento 'bingo/${this.sessionId}' atualizado (status: '${previousStatus}' → '${normalizedStatus}').`,
			details: {
				updatedDocs: [`${BINGO_COLLECTION}/${this.sessionId}`],
				previousStatus,
				status: normalizedStatus
			}
		});

		await this._recordLogs(logEntries, null, timestamp);
		return { sessionId: this.sessionId, status: normalizedStatus };
	}

	/**
	 * Inicia a sessão do bingo alterando `status` para `'live'`.
	 * O encerramento automático só ocorre quando um participante reivindica o último acerto da cartela,
	 * ou manualmente pelo operador/administrador.
	 */
	async startSession() {
		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			if (!store.session) {
				throw new Error(`Sessão '${this.sessionId}' não encontrada. Chame init() antes.`);
			}

			const previousStatus = store.session.status;
			const nextStatus = SESSION_STATUS.LIVE;
			const nowIso = new Date().toISOString();

			store.session = {
				...store.session,
				status: nextStatus,
				updatedAt: nowIso
			};

			for (const [pId, pData] of store.results.entries()) {
				store.results.set(pId, {
					...pData,
					nameLocked: true,
					bingoClaimed: false
				});
			}
			for (const [pId, sData] of store.scores.entries()) {
				store.scores.set(pId, {
					...sData,
					bingoClaimed: false
				});
			}

			const logEntries = [
				{
					type: LOG_OPERATION_TYPE.SESSION_STARTED,
					message: `Sessão '${this.sessionId}' iniciada manualmente pelo administrador (status: '${previousStatus}' → '${nextStatus}').`,
					details: { previousStatus, status: nextStatus }
				},
				{
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Documento 'bingo/${this.sessionId}' atualizado com status '${nextStatus}'.`,
					details: {
						updatedDocs: [`${BINGO_COLLECTION}/${this.sessionId}`],
						previousStatus,
						status: nextStatus
					}
				}
			];

			await this._recordLogs(logEntries);
			return { sessionId: this.sessionId, status: nextStatus };
		}

		const sessionSnap = await getDoc(this.sessionRef);

		if (!sessionSnap.exists()) {
			throw new Error(`Sessão '${this.sessionId}' não encontrada. Chame init() antes.`);
		}

		const previousStatus = sessionSnap.data().status;
		const nextStatus = SESSION_STATUS.LIVE;
		const timestamp = serverTimestamp();

		await updateDoc(this.sessionRef, {
			status: nextStatus,
			updatedAt: timestamp
		});

		const logEntries = [
			{
				type: LOG_OPERATION_TYPE.SESSION_STARTED,
				message: `Sessão '${this.sessionId}' iniciada manualmente pelo administrador (status: '${previousStatus}' → '${nextStatus}').`,
				details: { previousStatus, status: nextStatus }
			},
			{
				type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
				message: `Documento 'bingo/${this.sessionId}' atualizado com status '${nextStatus}'.`,
				details: {
					updatedDocs: [`${BINGO_COLLECTION}/${this.sessionId}`],
					previousStatus,
					status: nextStatus
				}
			}
		];

		await this._recordLogs(logEntries, null, timestamp);
		return { sessionId: this.sessionId, status: nextStatus };
	}

	/**
	 * Conclui a sessão do bingo por solicitação do admin (ou encerramento manual),
	 * alterando `status` para `'finished'`.
	 */
	async finishSession() {
		return this.updateSessionStatus(SESSION_STATUS.FINISHED, { reason: 'manual_admin_finish' });
	}

	/**
	 * Registra a ocorrência de um evento (`cardId`) na sessão, sincroniza automaticamente
	 * `results/{playerId}.cardStates` e `scores/{playerId}` (`eventsMatchedSoFar` + `matchedCardIds`)
	 * conforme as marcações de cada participante, mantendo a sessão em `'live'` até encerramento manual
	 * ou reivindicação de cartela fechada pelo participante.
	 *
	 * @param {number} cardId ID da carta/evento ocorrido (0..19)
	 */
	async recordOccurringEvent(cardId) {
		if (!Number.isInteger(cardId) || cardId < 0 || cardId >= TOTAL_BINGO_CARDS) {
			throw new RangeError(
				`cardId inválido: ${cardId}. Esperado inteiro entre 0 e ${TOTAL_BINGO_CARDS - 1}.`
			);
		}

		const cardMeta = BINGO_CARDS_SEED.find((c) => c.id === cardId) ?? {
			id: cardId,
			alias: `card_${cardId}`,
			guireptext: `Carta #${cardId}`,
			cardexcludes: []
		};

		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			if (!store.session) {
				throw new Error(`Sessão '${this.sessionId}' não encontrada. Chame init() antes.`);
			}

			const sessionData = store.session;
			const prevOccurringIds = Array.isArray(sessionData.occurringEventIds)
				? sessionData.occurringEventIds
				: [];
			const occurringSet = new Set(prevOccurringIds);
			occurringSet.add(cardId);
			const updatedOccurringIds = Array.from(occurringSet).sort((a, b) => a - b);
			const nowIso = new Date().toISOString();

			const playersWithCardInBoard = [];
			const playersMatchedThisCard = [];
			const playersPrematureOnThisCard = [];
			const totalPlayers = store.results.size;

			for (const [playerId, playerData] of store.results.entries()) {
				const selectedForPlayer =
					Array.isArray(playerData.cardStates) && playerData.cardStates.length === TOTAL_BINGO_CARDS
						? extractBoardSelectionFromStates(playerData.cardStates).selectedCardIds
						: (playerData.selectedCardIds ?? []);
				const prematureBeforeEvent = reconcilePrematureMarkedCardIds({
					selectedCardIds: selectedForPlayer,
					prevMarkedCardIds: playerData.markedCardIds ?? [],
					prevPrematureMarkedCardIds:
						playerData.prematureMarkedCardIds ?? playerData.ineffectiveMarkedCardIds,
					prevCardStates: playerData.cardStates,
					nextMarkedCardIds: playerData.markedCardIds ?? [],
					occurringEventIds: prevOccurringIds
				});
				const progress = computePlayerBoardProgress({
					cardStates: playerData.cardStates,
					selectedCardIds: playerData.selectedCardIds,
					markedCardIds: playerData.markedCardIds ?? [],
					prematureMarkedCardIds: prematureBeforeEvent,
					occurringEventIds: updatedOccurringIds
				});

				const hadCardInBoard = progress.cardStates[cardId] !== CARD_STATE.NOT_IN_BOARD;
				const wasValidatedHit = progress.cardStates[cardId] === CARD_STATE.MATCHED;
				const wasPrematureMark =
					hadCardInBoard && progress.prematureMarkedCardIds.includes(cardId);
				const playerName = playerData.playerName ?? playerId;
				const nextBingoClaimed =
					Boolean(playerData.bingoClaimed) &&
					progress.boardLength === PLAYER_BOARD_SIZE &&
					progress.eventsMatchedSoFar === progress.boardLength;

				if (hadCardInBoard) {
					playersWithCardInBoard.push({
						playerId,
						playerName,
						eventsMatchedSoFar: progress.eventsMatchedSoFar
					});
				}
				if (wasValidatedHit) {
					playersMatchedThisCard.push({
						playerId,
						playerName,
						eventsMatchedSoFar: progress.eventsMatchedSoFar
					});
				}
				if (wasPrematureMark) {
					playersPrematureOnThisCard.push({
						playerId,
						playerName,
						eventsMatchedSoFar: progress.eventsMatchedSoFar
					});
				}

				const preservedTiebreaker = computeNextTiebreakerBoardMarkings({
					prevSelectedCardIds: progress.selectedCardIds,
					prevMarkedCardIds: progress.markedInBoardIds,
					prevPrematureMarkedCardIds: progress.prematureMarkedCardIds,
					prevTiebreakerBoardMarkings: playerData.tiebreakerBoardMarkings,
					nextSelectedCardIds: progress.selectedCardIds,
					nextMarkedCardIds: progress.markedInBoardIds,
					nextPrematureMarkedCardIds: progress.prematureMarkedCardIds,
					occurringEventIds: updatedOccurringIds,
					zeroEpochMs: resolveSessionZeroEpochMs(sessionData),
					allowNewMarkEpoch: false
				});

				store.results.set(playerId, {
					...playerData,
					selectedCardIds: progress.selectedCardIds,
					prematureMarkedCardIds: progress.prematureMarkedCardIds,
					cardStates: progress.cardStates,
					tiebreakerBoardMarkings: preservedTiebreaker,
					bingoClaimed: nextBingoClaimed,
					nameLocked: true,
					updatedAt: nowIso
				});

				store.scores.set(playerId, {
					playerId,
					playerName,
					participantType: playerData.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL,
					teamId: playerData.teamId ?? null,
					selectedCardIds: progress.selectedCardIds,
					prematureMarkedCardIds: progress.prematureMarkedCardIds,
					eventsMatchedSoFar: progress.eventsMatchedSoFar,
					matchedCardIds: progress.matchedCardIds,
					tiebreakerBoardMarkings: preservedTiebreaker,
					bingoClaimed: nextBingoClaimed,
					updatedAt: nowIso
				});
			}

			const nextStatus =
				normalizeSessionStatus(sessionData.status) === SESSION_STATUS.FINISHED
					? SESSION_STATUS.FINISHED
					: SESSION_STATUS.LIVE;

			store.session = {
				...sessionData,
				occurringEventIds: updatedOccurringIds,
				status: nextStatus,
				updatedAt: nowIso
			};

			const logEntries = [
				{
					type: LOG_OPERATION_TYPE.EVENT_OCCURRED,
					message: `Ocorrência prevista registrada: Carta #${cardId} (${cardMeta.alias}) — "${cardMeta.guireptext}"`,
					details: {
						cardId,
						alias: cardMeta.alias,
						guireptext: cardMeta.guireptext,
						occurringEventIds: updatedOccurringIds
					}
				},
				{
					type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
					message: `Subcoleções e documentos atualizados: 'bingo/${this.sessionId}.occurringEventIds' (${updatedOccurringIds.length} evento(s)), '${SUBCOLLECTIONS.RESULTS}' (${totalPlayers} doc(s)) e '${SUBCOLLECTIONS.SCORES}' (${totalPlayers} doc(s)). Cartelas com a carta #${cardId}: ${playersWithCardInBoard.length}/${totalPlayers} (validada por ${playersMatchedThisCard.length}; marcação precoce sem efeito em ${playersPrematureOnThisCard.length}).`,
					details: {
						cardId,
						occurringEventIds: updatedOccurringIds,
						totalPlayers,
						playersWithCardInBoard,
						playersMatchedThisCard,
						playersPrematureOnThisCard,
						status: nextStatus
					}
				}
			];

			await this._recordLogs(logEntries);
			return { occurringEventIds: updatedOccurringIds, status: nextStatus };
		}

		const [sessionSnap, resultsSnap] = await Promise.all([
			getDoc(this.sessionRef),
			getDocs(this.resultsColRef)
		]);

		if (!sessionSnap.exists()) {
			throw new Error(`Sessão '${this.sessionId}' não encontrada. Chame init() antes.`);
		}

		const sessionData = sessionSnap.data();
		const prevOccurringIds = Array.isArray(sessionData.occurringEventIds)
			? sessionData.occurringEventIds
			: [];
		const occurringSet = new Set(prevOccurringIds);
		occurringSet.add(cardId);
		const updatedOccurringIds = Array.from(occurringSet).sort((a, b) => a - b);

		const timestamp = serverTimestamp();
		const batch = writeBatch(this.db);

		const playersWithCardInBoard = [];
		const playersMatchedThisCard = [];
		const playersPrematureOnThisCard = [];
		const totalPlayers = resultsSnap.docs.length;

		for (const playerDoc of resultsSnap.docs) {
			const playerData = playerDoc.data();
			const selectedForPlayer =
				Array.isArray(playerData.cardStates) && playerData.cardStates.length === TOTAL_BINGO_CARDS
					? extractBoardSelectionFromStates(playerData.cardStates).selectedCardIds
					: (playerData.selectedCardIds ?? []);
			const prematureBeforeEvent = reconcilePrematureMarkedCardIds({
				selectedCardIds: selectedForPlayer,
				prevMarkedCardIds: playerData.markedCardIds ?? [],
				prevPrematureMarkedCardIds:
					playerData.prematureMarkedCardIds ?? playerData.ineffectiveMarkedCardIds,
				prevCardStates: playerData.cardStates,
				nextMarkedCardIds: playerData.markedCardIds ?? [],
				occurringEventIds: prevOccurringIds
			});
			const progress = computePlayerBoardProgress({
				cardStates: playerData.cardStates,
				selectedCardIds: playerData.selectedCardIds,
				markedCardIds: playerData.markedCardIds ?? [],
				prematureMarkedCardIds: prematureBeforeEvent,
				occurringEventIds: updatedOccurringIds
			});

			const hadCardInBoard = progress.cardStates[cardId] !== CARD_STATE.NOT_IN_BOARD;
			const wasValidatedHit = progress.cardStates[cardId] === CARD_STATE.MATCHED;
			const wasPrematureMark =
				hadCardInBoard && progress.prematureMarkedCardIds.includes(cardId);
			const playerName = playerData.playerName ?? playerDoc.id;
			const nextBingoClaimed =
				Boolean(playerData.bingoClaimed) &&
				progress.boardLength === PLAYER_BOARD_SIZE &&
				progress.eventsMatchedSoFar === progress.boardLength;

			if (hadCardInBoard) {
				playersWithCardInBoard.push({
					playerId: playerDoc.id,
					playerName,
					eventsMatchedSoFar: progress.eventsMatchedSoFar
				});
			}
			if (wasValidatedHit) {
				playersMatchedThisCard.push({
					playerId: playerDoc.id,
					playerName,
					eventsMatchedSoFar: progress.eventsMatchedSoFar
				});
			}
			if (wasPrematureMark) {
				playersPrematureOnThisCard.push({
					playerId: playerDoc.id,
					playerName,
					eventsMatchedSoFar: progress.eventsMatchedSoFar
				});
			}

			const preservedTiebreaker = computeNextTiebreakerBoardMarkings({
				prevSelectedCardIds: progress.selectedCardIds,
				prevMarkedCardIds: progress.markedInBoardIds,
				prevPrematureMarkedCardIds: progress.prematureMarkedCardIds,
				prevTiebreakerBoardMarkings: playerData.tiebreakerBoardMarkings,
				nextSelectedCardIds: progress.selectedCardIds,
				nextMarkedCardIds: progress.markedInBoardIds,
				nextPrematureMarkedCardIds: progress.prematureMarkedCardIds,
				occurringEventIds: updatedOccurringIds,
				zeroEpochMs: resolveSessionZeroEpochMs(sessionData),
				allowNewMarkEpoch: false
			});

			batch.update(playerDoc.ref, {
				selectedCardIds: progress.selectedCardIds,
				prematureMarkedCardIds: progress.prematureMarkedCardIds,
				cardStates: progress.cardStates,
				tiebreakerBoardMarkings: preservedTiebreaker,
				bingoClaimed: nextBingoClaimed,
				nameLocked: true,
				updatedAt: timestamp
			});

			batch.set(
				this.scoreDocRef(playerDoc.id),
				{
					playerId: playerDoc.id,
					playerName,
					participantType: playerData.participantType ?? PARTICIPANT_TYPE.INDIVIDUAL,
					teamId: playerData.teamId ?? null,
					selectedCardIds: progress.selectedCardIds,
					prematureMarkedCardIds: progress.prematureMarkedCardIds,
					eventsMatchedSoFar: progress.eventsMatchedSoFar,
					matchedCardIds: progress.matchedCardIds,
					tiebreakerBoardMarkings: preservedTiebreaker,
					bingoClaimed: nextBingoClaimed,
					updatedAt: timestamp
				},
				{ merge: true }
			);
		}

		const nextStatus =
			normalizeSessionStatus(sessionData.status) === SESSION_STATUS.FINISHED
				? SESSION_STATUS.FINISHED
				: SESSION_STATUS.LIVE;

		batch.update(this.sessionRef, {
			occurringEventIds: updatedOccurringIds,
			status: nextStatus,
			updatedAt: timestamp
		});

		const logEntries = [
			{
				type: LOG_OPERATION_TYPE.EVENT_OCCURRED,
				message: `Ocorrência prevista registrada: Carta #${cardId} (${cardMeta.alias}) — "${cardMeta.guireptext}"`,
				details: {
					cardId,
					alias: cardMeta.alias,
					guireptext: cardMeta.guireptext,
					occurringEventIds: updatedOccurringIds
				}
			},
			{
				type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED,
				message: `Subcoleções e documentos atualizados: 'bingo/${this.sessionId}.occurringEventIds' (${updatedOccurringIds.length} evento(s)), '${SUBCOLLECTIONS.RESULTS}' (${totalPlayers} doc(s)) e '${SUBCOLLECTIONS.SCORES}' (${totalPlayers} doc(s)). Cartelas com a carta #${cardId}: ${playersWithCardInBoard.length}/${totalPlayers} (validada por ${playersMatchedThisCard.length}; marcação precoce sem efeito em ${playersPrematureOnThisCard.length}).`,
				details: {
					cardId,
					occurringEventIds: updatedOccurringIds,
					totalPlayers,
					playersWithCardInBoard,
					playersMatchedThisCard,
					playersPrematureOnThisCard,
					status: nextStatus
				}
			}
		];

		await this._recordLogs(logEntries, batch, timestamp);
		await batch.commit();
		return { occurringEventIds: updatedOccurringIds, status: nextStatus };
	}

	/**
	 * Retorna o placar ordenado decrescentemente por `eventsMatchedSoFar` a partir da subcoleção `scores`.
	 */
	async getLeaderboard() {
		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			return sortLeaderboardEntries(
				enrichScoresWithResults(
					Array.from(store.scores.values()),
					Array.from(store.results.values())
				)
			);
		}

		const [scoresSnap, resultsSnap] = await Promise.all([
			getDocs(query(this.scoresColRef, orderBy('eventsMatchedSoFar', 'desc'))),
			getDocs(this.resultsColRef)
		]);
		return sortLeaderboardEntries(
			enrichScoresWithResults(
				scoresSnap.docs.map((docSnap) => docSnap.data()),
				resultsSnap.docs.map((docSnap) => docSnap.data())
			)
		);
	}

	/**
	 * Determina o(s) vencedor(es) da sessão na subcoleção `scores`.
	 */
	async getWinners() {
		const leaderboard = await this.getLeaderboard();
		if (leaderboard.length === 0) {
			return { maxScore: 0, winners: [] };
		}

		const winners = resolveSessionWinners(leaderboard);
		const maxScore =
			winners.length > 0
				? (winners[0].eventsMatchedSoFar ?? 0)
				: (leaderboard[0].eventsMatchedSoFar ?? 0);
		return { maxScore, winners };
	}

	/**
	 * Retorna o histórico de logs de operações da sessão ordenado cronologicamente.
	 */
	async getLogs() {
		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			return sortLogsChronologically(store.logs);
		}

		const snapshot = await getDocs(this.logsColRef);
		const docs = snapshot.docs.map((docSnap) => docSnap.data());
		return sortLogsChronologically(docs);
	}

	/**
	 * Retorna um snapshot completo da sessão atual (sessão, cartas, resultados, placar, vencedores e logs).
	 */
	async getSessionSnapshot() {
		if (this.useLocalFallback) {
			const store = getOrCreateLocalSessionStore(this.sessionId);
			const session = store.session
				? {
					...store.session,
					status: normalizeSessionStatus(store.session.status) ?? store.session.status
				}
				: null;
			const cards =
				store.carding.size > 0
					? Array.from(store.carding.values()).sort((a, b) => a.id - b.id)
					: BINGO_CARDS_SEED.map((c) => ({ ...c, cardexcludes: [...c.cardexcludes] }));
			const results = Array.from(store.results.values());
			const leaderboard = sortLeaderboardEntries(
				enrichScoresWithResults(Array.from(store.scores.values()), results)
			);
			const winners = resolveSessionWinners(leaderboard);
			const completedPlayers = resolveCompletedPlayers(leaderboard, session?.status);

			return {
				initialized: Boolean(session),
				sessionId: this.sessionId,
				persistenceMode: 'local',
				session,
				registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({ ...t })),
				cards,
				results,
				leaderboard,
				winners,
				completedPlayers,
				logs: sortLogsChronologically(store.logs)
			};
		}

		const [sessionSnap, cardsSnap, resultsSnap, scoresSnap, logsSnap] = await Promise.all([
			getDoc(this.sessionRef),
			getDocs(this.cardingColRef),
			getDocs(this.resultsColRef),
			getDocs(this.scoresColRef),
			getDocs(this.logsColRef)
		]);

		const rawSession = sessionSnap.exists() ? sessionSnap.data() : null;
		const session = rawSession
			? {
				...rawSession,
				status: normalizeSessionStatus(rawSession.status) ?? rawSession.status
			}
			: null;
		const cards =
			cardsSnap.docs.length > 0
				? cardsSnap.docs.map((d) => d.data()).sort((a, b) => a.id - b.id)
				: BINGO_CARDS_SEED.map((c) => ({ ...c, cardexcludes: [...c.cardexcludes] }));
		const results = resultsSnap.docs.map((d) => d.data());
		const leaderboard = sortLeaderboardEntries(
			enrichScoresWithResults(
				scoresSnap.docs.map((d) => d.data()),
				results
			)
		);
		const winners = resolveSessionWinners(leaderboard);
		const completedPlayers = resolveCompletedPlayers(leaderboard, session?.status);
		const logs = sortLogsChronologically(logsSnap.docs.map((d) => d.data()));

		return {
			initialized: sessionSnap.exists(),
			sessionId: this.sessionId,
			persistenceMode: 'firestore',
			session,
			registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({ ...t })),
			cards,
			results,
			leaderboard,
			winners,
			completedPlayers,
			logs
		};
	}

	/**
	 * Lista todas as sessões conhecidas e retorna seus resultados e pontuações
	 * (CHECKPOINT 4e: visualização dos resultados e pontuação das sessões anteriores de todas as equipes/usuários).
	 *
	 * @param {object} [options]
	 * @param {string | null} [options.excludeSessionId=null] Opcionalmente exclui uma sessão específica
	 * @param {boolean} [options.onlyFinished=false] Se verdadeiro, filtra apenas sessões com status `'finished'`
	 */
	async getPreviousSessionsHistory({ excludeSessionId = null, onlyFinished = false } = {}) {
		if (this.useLocalFallback) {
			const sessionIds = listKnownLocalSessionIds();
			const history = [];

			for (const id of sessionIds) {
				if (excludeSessionId && id === excludeSessionId) continue;
				const store = getOrCreateLocalSessionStore(id);
				if (!store.session) continue;

				const normalizedStatus =
					normalizeSessionStatus(store.session.status) ?? store.session.status;
				if (onlyFinished && normalizedStatus !== SESSION_STATUS.FINISHED) continue;

				const rawResults = Array.from(store.results.values());
				const leaderboard = sortLeaderboardEntries(
					enrichScoresWithResults(Array.from(store.scores.values()), rawResults)
				);
				const results = rawResults.map((r) => {
					const { credentials, ...publicResult } = r;
					return publicResult;
				});
				const winners = resolveSessionWinners(leaderboard);

				history.push({
					sessionId: id,
					status: normalizedStatus,
					thresholdDistanceMeters: store.session.thresholdDistanceMeters ?? 1550,
					occurringEventIds: store.session.occurringEventIds ?? [],
					createdAt: store.session.createdAt ?? null,
					updatedAt: store.session.updatedAt ?? null,
					leaderboard,
					results,
					winners
				});
			}

			return history.sort((a, b) =>
				String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
			);
		}

		const bingoCol = collection(this.db, BINGO_COLLECTION);
		const sessionsSnap = await getDocs(bingoCol);
		const history = [];

		for (const sessionDoc of sessionsSnap.docs) {
			const id = sessionDoc.id;
			if (excludeSessionId && id === excludeSessionId) continue;
			const sData = sessionDoc.data();
			const normalizedStatus = normalizeSessionStatus(sData.status) ?? sData.status;
			if (onlyFinished && normalizedStatus !== SESSION_STATUS.FINISHED) continue;

			const [scoresSnap, resultsSnap] = await Promise.all([
				getDocs(collection(this.db, BINGO_COLLECTION, id, SUBCOLLECTIONS.SCORES)),
				getDocs(collection(this.db, BINGO_COLLECTION, id, SUBCOLLECTIONS.RESULTS))
			]);

			const rawResults = resultsSnap.docs.map((d) => d.data());
			const leaderboard = sortLeaderboardEntries(
				enrichScoresWithResults(
					scoresSnap.docs.map((d) => d.data()),
					rawResults
				)
			);
			const results = rawResults.map((r) => {
				const { credentials, ...publicResult } = r;
				return publicResult;
			});
			const winners = resolveSessionWinners(leaderboard);

			history.push({
				sessionId: id,
				status: normalizedStatus,
				thresholdDistanceMeters: sData.thresholdDistanceMeters ?? 1550,
				occurringEventIds: sData.occurringEventIds ?? [],
				createdAt: sData.createdAt ?? null,
				updatedAt: sData.updatedAt ?? null,
				leaderboard,
				results,
				winners
			});
		}

		return history;
	}

	/**
	 * Assina continuamente todas as atualizações de estado e logs da sessão em tempo real.
	 *
	 * @param {(snapshot: Awaited<ReturnType<BingoDatabase['getSessionSnapshot']>>) => void} onUpdate
	 * @param {(error: Error) => void} [onError]
	 * @returns {() => void} Função para cancelar a assinatura
	 */
	subscribe(onUpdate, onError) {
		if (this.useLocalFallback) {
			const emit = () => {
				this.getSessionSnapshot()
					.then(onUpdate)
					.catch((err) => onError?.(err));
			};

			if (!localListeners.has(this.sessionId)) {
				localListeners.set(this.sessionId, new Set());
			}
			localListeners.get(this.sessionId).add(emit);

			const handleStorage = (event) => {
				if (event.key === getStorageKey(this.sessionId)) {
					localSessionsStore.delete(this.sessionId);
					emit();
				}
			};

			if (typeof window !== 'undefined') {
				window.addEventListener('storage', handleStorage);
			}

			emit();

			return () => {
				localListeners.get(this.sessionId)?.delete(emit);
				if (typeof window !== 'undefined') {
					window.removeEventListener('storage', handleStorage);
				}
			};
		}

		let session = null;
		let initialized = false;
		let cards = BINGO_CARDS_SEED.map((c) => ({ ...c, cardexcludes: [...c.cardexcludes] }));
		let results = [];
		let rawScores = [];
		let logs = [];

		const emitCombined = () => {
			const leaderboard = sortLeaderboardEntries(
				enrichScoresWithResults(rawScores, results)
			);
			const winners = resolveSessionWinners(leaderboard);
			const completedPlayers = resolveCompletedPlayers(leaderboard, session?.status);

			onUpdate({
				initialized,
				sessionId: this.sessionId,
				persistenceMode: 'firestore',
				session,
				registeredTeams: REGISTERED_TOURNAMENT_TEAMS.map((t) => ({ ...t })),
				cards,
				results,
				leaderboard,
				winners,
				completedPlayers,
				logs
			});
		};

		const handleSnapshotError = (err) => {
			if (onError) onError(err);
		};

		const unsubSession = onSnapshot(
			this.sessionRef,
			(snap) => {
				initialized = snap.exists();
				const raw = snap.exists() ? snap.data() : null;
				session = raw
					? { ...raw, status: normalizeSessionStatus(raw.status) ?? raw.status }
					: null;
				emitCombined();
			},
			handleSnapshotError
		);

		const unsubCards = onSnapshot(
			this.cardingColRef,
			(snap) => {
				if (snap.docs.length > 0) {
					cards = snap.docs.map((d) => d.data()).sort((a, b) => a.id - b.id);
				}
				emitCombined();
			},
			handleSnapshotError
		);

		const unsubResults = onSnapshot(
			this.resultsColRef,
			(snap) => {
				results = snap.docs.map((d) => d.data());
				emitCombined();
			},
			handleSnapshotError
		);

		const unsubScores = onSnapshot(
			this.scoresColRef,
			(snap) => {
				rawScores = snap.docs.map((d) => d.data());
				emitCombined();
			},
			handleSnapshotError
		);

		const unsubLogs = onSnapshot(
			this.logsColRef,
			(snap) => {
				logs = sortLogsChronologically(snap.docs.map((d) => d.data()));
				emitCombined();
			},
			handleSnapshotError
		);

		return () => {
			unsubSession();
			unsubCards();
			unsubResults();
			unsubScores();
			unsubLogs();
		};
	}

	/** Referência para a coleção global de administradores/operadores `bingo_admins` */
	get adminsColRef() {
		return collection(this.db, ADMINS_COLLECTION);
	}

	/**
	 * Referência para `bingo_admins/{adminId}`
	 * @param {string} adminId
	 */
	adminDocRef(adminId) {
		return doc(this.adminsColRef, adminId);
	}

	/**
	 * Hidrata o único operador conhecido do cliente na memória do servidor quando em modo local fallback.
	 * @param {Array<object>} [adminsList=[]]
	 */
	hydrateLocalFallbackAdmins(adminsList = []) {
		if (!this.useLocalFallback || !Array.isArray(adminsList)) return;
		const store = getOrLoadLocalAdminsStore();
		for (const adm of adminsList) {
			if (!adm?.adminId) continue;
			if (store.has(adm.adminId)) {
				store.set(adm.adminId, { ...adm });
				break;
			}
			if (store.size < MAX_ADMIN_OPERATORS) {
				store.set(adm.adminId, { ...adm });
			}
			if (store.size >= MAX_ADMIN_OPERATORS) break;
		}
	}

	/**
	 * Lista todos os administradores/operadores cadastrados (máximo de 1 permitido).
	 * @returns {Promise<Array<object>>}
	 */
	async listAdminOperators() {
		if (this.useLocalFallback) {
			const store = getOrLoadLocalAdminsStore();
			return Array.from(store.values()).slice(0, MAX_ADMIN_OPERATORS);
		}

		const snap = await getDocs(this.adminsColRef);
		return snap.docs.map((d) => d.data());
	}

	/**
	 * Realiza o upsert de APENAS UM administrador/operador no banco de dados.
	 * Se já existir um operador cadastrado com `adminId` distinto, rejeita a operação
	 * para preservar a integridade do jogo.
	 *
	 * @param {object} params
	 * @param {string} params.adminId
	 * @param {string} params.adminName
	 * @param {object} params.credentials
	 */
	async upsertAdminOperator({ adminId, adminName, credentials }) {
		const cleanId = String(adminId ?? '').trim();
		const cleanName = String(adminName ?? '').trim();
		if (!cleanId || !cleanName) {
			throw new Error('Identificação de administrador/operador inválida.');
		}

		if (this.useLocalFallback) {
			const store = getOrLoadLocalAdminsStore();
			const existing = store.get(cleanId);
			if (!existing && store.size >= MAX_ADMIN_OPERATORS) {
				throw new Error(ADMIN_ALREADY_REGISTERED_ERR_MSG);
			}

			const nowIso = new Date().toISOString();
			const payload = {
				adminId: cleanId,
				adminName: cleanName,
				role: 'admin',
				credentials: credentials ?? existing?.credentials ?? null,
				createdAt: existing?.createdAt ?? nowIso,
				updatedAt: nowIso
			};
			store.set(cleanId, payload);
			persistLocalAdminsStore();
			return payload;
		}

		const allAdminsSnap = await getDocs(this.adminsColRef);
		const hasOtherAdmin = allAdminsSnap.docs.some((d) => d.id !== cleanId);
		if (hasOtherAdmin || (!allAdminsSnap.docs.some((d) => d.id === cleanId) && allAdminsSnap.size >= MAX_ADMIN_OPERATORS)) {
			throw new Error(ADMIN_ALREADY_REGISTERED_ERR_MSG);
		}

		const existingDoc = allAdminsSnap.docs.find((d) => d.id === cleanId) ?? null;
		const timestamp = serverTimestamp();
		const batch = writeBatch(this.db);
		const payload = {
			adminId: cleanId,
			adminName: cleanName,
			role: 'admin',
			credentials: credentials ?? (existingDoc ? existingDoc.data()?.credentials : null),
			...(existingDoc ? {} : { createdAt: timestamp }),
			updatedAt: timestamp
		};
		batch.set(this.adminDocRef(cleanId), payload, { merge: true });
		await batch.commit();
		return payload;
	}
}

/**
 * Factory helper para instanciar e, opcionalmente, inicializar o banco do Mousetrap Bingo.
 *
 * @param {object} [options]
 * @param {import('firebase/firestore').Firestore} [options.db]
 * @param {string} [options.sessionId]
 * @param {boolean} [options.useLocalFallback]
 * @returns {BingoDatabase}
 */
export function createBingoDatabase(options) {
	return new BingoDatabase(options);
}
