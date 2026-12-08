import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { setGlobalOptions } from 'firebase-functions/v2';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';

initializeApp();

export const db = getFirestore();

setGlobalOptions({
	region: 'southamerica-east1',
	maxInstances: 10
});

const PLAYER_BOARD_SIZE = 10;
const TOTAL_BINGO_CARDS = 20;

function resolveSessionZeroEpochMs(session) {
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

function normalizeTiebreakerBoardMarkings(rawMarkings, size = PLAYER_BOARD_SIZE) {
	const source = Array.isArray(rawMarkings) ? rawMarkings : [];
	return Array.from({ length: size }, (_, idx) => {
		const val = source[idx];
		return typeof val === 'number' && Number.isFinite(val) && val >= 0
			? Math.round(val)
			: null;
	});
}

function reconcileTiebreakerBoardMarkings({
	prevSelectedCardIds = [],
	prevMarkedCardIds = [],
	prevTiebreakerBoardMarkings = [],
	afterTiebreakerBoardMarkings = undefined,
	nextSelectedCardIds = [],
	nextMarkedCardIds = [],
	occurringEventIds = [],
	zeroEpochMs = 0,
	nowMs = Date.now(),
	allowNewMarkEpoch = true
} = {}) {
	const normPrev = normalizeTiebreakerBoardMarkings(prevTiebreakerBoardMarkings);
	const normAfter = Array.isArray(afterTiebreakerBoardMarkings)
		? normalizeTiebreakerBoardMarkings(afterTiebreakerBoardMarkings)
		: null;
	const occurringSet = new Set(occurringEventIds ?? []);
	const prevMarkedSet = new Set(prevMarkedCardIds ?? []);
	const prevEpochByCardId = new Map();

	for (let i = 0; i < Math.min(PLAYER_BOARD_SIZE, prevSelectedCardIds.length); i += 1) {
		const cId = prevSelectedCardIds[i];
		if (
			Number.isInteger(cId) &&
			prevMarkedSet.has(cId) &&
			occurringSet.has(cId) &&
			normPrev[i] !== null
		) {
			prevEpochByCardId.set(cId, normPrev[i]);
		}
	}

	const safeZero = Number.isFinite(zeroEpochMs) && zeroEpochMs > 0 ? zeroEpochMs : 0;
	const relEpoch = Math.max(0, Math.round(nowMs - safeZero));
	const nextMarkedSet = new Set(nextMarkedCardIds ?? []);

	return Array.from({ length: PLAYER_BOARD_SIZE }, (_, slotIdx) => {
		const cardId = nextSelectedCardIds[slotIdx];
		if (
			!Number.isInteger(cardId) ||
			!nextMarkedSet.has(cardId) ||
			!occurringSet.has(cardId)
		) {
			return null;
		}
		if (prevEpochByCardId.has(cardId)) {
			return prevEpochByCardId.get(cardId);
		}
		if (!prevMarkedSet.has(cardId) && allowNewMarkEpoch) {
			if (normAfter && normAfter[slotIdx] !== null) {
				return normAfter[slotIdx];
			}
			return relEpoch;
		}
		return null;
	});
}

function evaluateBoardProgress(playerData, markedCardIds, occurringSet) {
	const selectedSet = new Set();
	if (Array.isArray(playerData?.cardStates) && playerData.cardStates.length === TOTAL_BINGO_CARDS) {
		playerData.cardStates.forEach((state, id) => {
			if (state !== -1) selectedSet.add(id);
		});
	} else if (Array.isArray(playerData?.selectedCardIds)) {
		playerData.selectedCardIds.forEach((id) => {
			if (Number.isInteger(id) && id >= 0 && id < TOTAL_BINGO_CARDS) {
				selectedSet.add(id);
			}
		});
	}
	const selectedCardIds = Array.from(selectedSet).sort((a, b) => a - b);

	const markedSet = new Set();
	for (const id of Array.isArray(markedCardIds) ? markedCardIds : []) {
		if (Number.isInteger(id) && selectedSet.has(id)) {
			markedSet.add(id);
		}
	}

	const cardStates = Array.from({ length: TOTAL_BINGO_CARDS }, (_, id) => {
		if (!selectedSet.has(id)) return -1;
		return occurringSet.has(id) && markedSet.has(id) ? 1 : 0;
	});

	const matchedCardIds = [];
	for (let id = 0; id < cardStates.length; id += 1) {
		if (cardStates[id] === 1) {
			matchedCardIds.push(id);
		}
	}

	return {
		boardLength: selectedSet.size,
		selectedCardIds,
		markedInBoardIds: Array.from(markedSet).sort((a, b) => a - b),
		cardStates,
		matchedCardIds,
		eventsMatchedSoFar: matchedCardIds.length
	};
}

function arraysEqual(a = [], b = []) {
	return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

/**
 * Gatilho Firestore que sincroniza automaticamente `results/{playerId}.cardStates`,
 * `scores/{playerId}` (`eventsMatchedSoFar` + `matchedCardIds`) e o `status` da sessão
 * (`'live'` caso não esteja `'finished'`) sempre que `occurringEventIds` for atualizado em `bingo/{sessionId}`.
 */
export const syncScoresOnOccurringEvents = onDocumentUpdated(
	'bingo/{sessionId}',
	async (event) => {
		const beforeData = event.data?.before.data();
		const afterData = event.data?.after.data();
		if (!afterData) return;

		const prevEvents = beforeData?.occurringEventIds ?? [];
		const nextEvents = afterData?.occurringEventIds ?? [];

		if (arraysEqual(prevEvents, nextEvents)) {
			return;
		}

		const occurringSet = new Set(nextEvents);
		const sessionRef = event.data.after.ref;
		const sessionId = event.params.sessionId;
		const resultsSnap = await sessionRef.collection('results').get();

		const batch = db.batch();
		const timestamp = FieldValue.serverTimestamp();
		let anyResultChanged = false;

		for (const playerDoc of resultsSnap.docs) {
			const playerData = playerDoc.data();
			const prevStates = Array.isArray(playerData.cardStates) ? playerData.cardStates : [];
			const progress = evaluateBoardProgress(
				playerData,
				playerData.markedCardIds ?? [],
				occurringSet
			);
			const nextBingoClaimed =
				Boolean(playerData.bingoClaimed) &&
				progress.boardLength === PLAYER_BOARD_SIZE &&
				progress.eventsMatchedSoFar === progress.boardLength;

			const tiebreakerBoardMarkings = reconcileTiebreakerBoardMarkings({
				prevSelectedCardIds: progress.selectedCardIds,
				prevMarkedCardIds: progress.markedInBoardIds,
				prevTiebreakerBoardMarkings: playerData.tiebreakerBoardMarkings,
				afterTiebreakerBoardMarkings: playerData.tiebreakerBoardMarkings,
				nextSelectedCardIds: progress.selectedCardIds,
				nextMarkedCardIds: progress.markedInBoardIds,
				occurringEventIds: nextEvents,
				zeroEpochMs: resolveSessionZeroEpochMs(afterData),
				allowNewMarkEpoch: false
			});

			const statesChanged = !arraysEqual(prevStates, progress.cardStates);
			const claimChanged = Boolean(playerData.bingoClaimed) !== nextBingoClaimed;
			const tiebreakerChanged = !arraysEqual(
				normalizeTiebreakerBoardMarkings(playerData.tiebreakerBoardMarkings),
				tiebreakerBoardMarkings
			);

			if (statesChanged || claimChanged || tiebreakerChanged) {
				anyResultChanged = true;
				const playerName = playerData.playerName ?? playerDoc.id;

				batch.update(playerDoc.ref, {
					selectedCardIds: progress.selectedCardIds,
					cardStates: progress.cardStates,
					tiebreakerBoardMarkings,
					bingoClaimed: nextBingoClaimed,
					nameLocked: true,
					updatedAt: timestamp
				});

				const scoreRef = sessionRef.collection('scores').doc(playerDoc.id);
				batch.set(
					scoreRef,
					{
						playerId: playerDoc.id,
						playerName,
						participantType: playerData.participantType ?? 'individual',
						teamId: playerData.teamId ?? null,
						selectedCardIds: progress.selectedCardIds,
						eventsMatchedSoFar: progress.eventsMatchedSoFar,
						matchedCardIds: progress.matchedCardIds,
						tiebreakerBoardMarkings,
						bingoClaimed: nextBingoClaimed,
						updatedAt: timestamp
					},
					{ merge: true }
				);
			}
		}

		const nextStatus =
			afterData.status === 'finished'
				? 'finished'
				: nextEvents.length > 0
					? 'live'
					: (afterData.status ?? 'lobby');

		const statusChanged = afterData.status !== nextStatus;
		if (statusChanged) {
			batch.update(sessionRef, {
				status: nextStatus,
				updatedAt: timestamp
			});
		}

		if (!anyResultChanged && !statusChanged) return;

		const now = new Date();
		const timestampMs = now.getTime();
		const timestampIso = now.toISOString();
		const logsCol = sessionRef.collection('logs');

		batch.set(logsCol.doc(`log_${timestampMs}_cf_sync`), {
			id: `log_${timestampMs}_cf_sync`,
			sessionId,
			type: 'subcollections_updated',
			label: 'Atualização de subcoleções e documentos',
			message: `[Cloud Function] Subcoleções 'results' e 'scores' sincronizadas automaticamente para ${resultsSnap.size} jogador(es).`,
			details: {
				source: 'cloud_function',
				occurringEventIds: nextEvents,
				status: nextStatus
			},
			timestampIso,
			timestampMs,
			seq: 1,
			createdAt: timestamp
		});

		await batch.commit();
	}
);

/**
 * Gatilho Firestore idempotente que reconcilia `cardStates`, `scores/{playerId}` e o encerramento
 * por reivindicação de Bingo quando `markedCardIds` é atualizado em `bingo/{sessionId}/results/{playerId}`.
 */
export const syncScoresOnPlayerMarkUpdated = onDocumentUpdated(
	'bingo/{sessionId}/results/{playerId}',
	async (event) => {
		const beforeData = event.data?.before.data();
		const afterData = event.data?.after.data();
		if (!beforeData || !afterData) return;

		const prevMarked = Array.isArray(beforeData.markedCardIds) ? beforeData.markedCardIds : [];
		const nextMarked = Array.isArray(afterData.markedCardIds) ? afterData.markedCardIds : [];
		if (arraysEqual(prevMarked, nextMarked)) return;

		const sessionId = event.params.sessionId;
		const playerId = event.params.playerId;
		const sessionRef = db.collection('bingo').doc(sessionId);
		const scoreRef = sessionRef.collection('scores').doc(playerId);

		const [sessionSnap, scoreSnap] = await Promise.all([sessionRef.get(), scoreRef.get()]);
		if (!sessionSnap.exists) return;

		const sessionData = sessionSnap.data() ?? {};
		const occurringSet = new Set(sessionData.occurringEventIds ?? []);
		const prevProgress = evaluateBoardProgress(beforeData, prevMarked, occurringSet);
		const nextProgress = evaluateBoardProgress(afterData, nextMarked, occurringSet);

		const filledBoardLength = nextProgress.boardLength;
		const isBingoClaim =
			sessionData.status === 'live' &&
			filledBoardLength === PLAYER_BOARD_SIZE &&
			prevProgress.eventsMatchedSoFar === filledBoardLength - 1 &&
			nextProgress.eventsMatchedSoFar === filledBoardLength;
		const nextBingoClaimed =
			isBingoClaim ||
			(Boolean(afterData.bingoClaimed) &&
				filledBoardLength === PLAYER_BOARD_SIZE &&
				nextProgress.eventsMatchedSoFar === filledBoardLength);

		const nextTiebreaker = reconcileTiebreakerBoardMarkings({
			prevSelectedCardIds: prevProgress.selectedCardIds,
			prevMarkedCardIds: prevProgress.markedInBoardIds,
			prevTiebreakerBoardMarkings: beforeData.tiebreakerBoardMarkings,
			afterTiebreakerBoardMarkings: afterData.tiebreakerBoardMarkings,
			nextSelectedCardIds: nextProgress.selectedCardIds,
			nextMarkedCardIds: nextProgress.markedInBoardIds,
			occurringEventIds: sessionData.occurringEventIds ?? [],
			zeroEpochMs: resolveSessionZeroEpochMs(sessionData),
			allowNewMarkEpoch: true
		});

		const currentScore = scoreSnap.exists ? scoreSnap.data() : null;
		const statesSynced = arraysEqual(afterData.cardStates ?? [], nextProgress.cardStates);
		const tiebreakerSynced = arraysEqual(
			normalizeTiebreakerBoardMarkings(afterData.tiebreakerBoardMarkings),
			nextTiebreaker
		);
		const scoreSynced =
			currentScore &&
			currentScore.eventsMatchedSoFar === nextProgress.eventsMatchedSoFar &&
			arraysEqual(currentScore.matchedCardIds ?? [], nextProgress.matchedCardIds) &&
			arraysEqual(
				normalizeTiebreakerBoardMarkings(currentScore.tiebreakerBoardMarkings),
				nextTiebreaker
			) &&
			Boolean(currentScore.bingoClaimed) === nextBingoClaimed;
		const statusSynced = !isBingoClaim || sessionData.status === 'finished';

		if (
			statesSynced &&
			tiebreakerSynced &&
			scoreSynced &&
			statusSynced &&
			Boolean(afterData.bingoClaimed) === nextBingoClaimed
		) {
			return;
		}

		const batch = db.batch();
		const timestamp = FieldValue.serverTimestamp();
		const playerName = afterData.playerName ?? playerId;

		batch.update(event.data.after.ref, {
			selectedCardIds: nextProgress.selectedCardIds,
			markedCardIds: nextProgress.markedInBoardIds,
			cardStates: nextProgress.cardStates,
			tiebreakerBoardMarkings: nextTiebreaker,
			bingoClaimed: nextBingoClaimed,
			updatedAt: timestamp
		});

		batch.set(
			scoreRef,
			{
				playerId,
				playerName,
				participantType: afterData.participantType ?? 'individual',
				teamId: afterData.teamId ?? null,
				selectedCardIds: nextProgress.selectedCardIds,
				eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
				matchedCardIds: nextProgress.matchedCardIds,
				tiebreakerBoardMarkings: nextTiebreaker,
				bingoClaimed: nextBingoClaimed,
				updatedAt: timestamp
			},
			{ merge: true }
		);

		if (isBingoClaim && sessionData.status !== 'finished') {
			const now = new Date();
			const timestampMs = now.getTime();
			const timestampIso = now.toISOString();
			const logsCol = sessionRef.collection('logs');

			batch.update(sessionRef, {
				status: 'finished',
				updatedAt: timestamp
			});

			batch.set(logsCol.doc(`log_${timestampMs}_cf_bingo`), {
				id: `log_${timestampMs}_cf_bingo`,
				sessionId,
				type: 'board_completed',
				label: 'Fechamento de cartela',
				message: `[Cloud Function] Bingo reivindicado por '${playerName}' (${playerId}) ao marcar o último acerto (${filledBoardLength}/${filledBoardLength}).`,
				details: {
					source: 'cloud_function',
					winners: [
						{
							playerId,
							playerName,
							eventsMatchedSoFar: nextProgress.eventsMatchedSoFar,
							matchedCardIds: nextProgress.matchedCardIds,
							bingoClaimed: true
						}
					]
				},
				timestampIso,
				timestampMs,
				seq: 1,
				createdAt: timestamp
			});

			batch.set(logsCol.doc(`log_${timestampMs + 1}_cf_finish`), {
				id: `log_${timestampMs + 1}_cf_finish`,
				sessionId,
				type: 'session_finished',
				label: 'Encerramento de sessão',
				message: `[Cloud Function] Sessão '${sessionId}' finalizada após reivindicação de Bingo por '${playerName}'.`,
				details: {
					source: 'cloud_function',
					reason: 'bingo_claimed',
					status: 'finished',
					playerId,
					playerName
				},
				timestampIso,
				timestampMs: timestampMs + 1,
				seq: 2,
				createdAt: timestamp
			});
		}

		await batch.commit();
	}
);
