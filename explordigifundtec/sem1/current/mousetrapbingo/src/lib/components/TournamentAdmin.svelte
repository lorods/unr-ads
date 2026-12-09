<script>
	import {onMount, tick} from 'svelte';
	import {
		BINGO_CARDS_SEED,
		PLAYER_BOARD_SIZE,
		TOTAL_BINGO_CARDS,
		generateValidCardSelection,
		validateCardSelection
	} from '$lib/db/cardingSeed.js';
	import {
		ADMIN_ALREADY_REGISTERED_ERR_MSG,
		ADMIN_MIN_PASSWD_LEN,
		CARD_STATE,
		DEFAULT_SESSION_ID,
		LOG_OPERATION_LABELS,
		LOG_OPERATION_TYPE,
		MAX_ADMIN_OPERATORS,
		PARTICIPANT_TYPE,
		REGISTERED_TOURNAMENT_TEAMS,
		SESSION_STATUS,
		createBingoDatabase,
		extractBoardSelectionFromStates,
		extractParticipantTiebreakerProfile,
		formatRelativeMarkingEpoch,
		normalizeTiebreakerBoardMarkings,
		validateAdminRegistration
	} from '$lib/db/bingoDatabase.js';
	import {isFirebaseConfigured} from '$lib/firebase/client.js';

	const ADMIN_AUTH_STORAGE_KEY = 'mousetrapbingo_admin_auth';

	let sessionId = $state(DEFAULT_SESSION_ID);
	let thresholdDistanceMeters = $state(1550);
	let forceLocalMode = $state(!isFirebaseConfigured);

	// Estado de autenticação do administrador/operador (padrão AES-256-GCM + scrypt, senha >= 12 caracteres, limite de 1 operador)
	let connectedAdmin = $state(null); // { adminId, adminName, role: 'admin', authToken, credentials }
	let knownAdminOperators = $state([]);
	let serverHasRegisteredAdmin = $state(false);
	let showAdminIdentityDialog = $state(false);
	let adminDialogMode = $state('register'); // 'register' | 'reaccess'
	let adminNameInput = $state('');
	let adminPasswdInput = $state('');
	let adminDialogServerError = $state('');
	let adminDialogSubmitting = $state(false);

	let snapshot = $state({
		initialized: false,
		sessionId: DEFAULT_SESSION_ID,
		persistenceMode: !isFirebaseConfigured ? 'local' : 'firestore',
		session: null,
		cards: BINGO_CARDS_SEED.map((c) => ({...c, cardexcludes: [...c.cardexcludes]})),
		results: [],
		leaderboard: [],
		winners: [],
		completedPlayers: [],
		logs: []
	});

	let busyAction = $state('');
	let feedbackMessage = $state('');
	let feedbackType = $state('info'); // 'info' | 'success' | 'error'

	// Filtros e controles do Log de Operações
	let selectedLogType = $state('all');
	let logSearchQuery = $state('');
	let logOrderNewestFirst = $state(true);
	let autoScrollLog = $state(true);
	let logContainerEl = $state(null);

	// Formulário de inicialização de jogador e cartela
	let newPlayerId = $state('equipe_01');
	let newPlayerName = $state('Equipe Ratoeira Turbo');
	let selectedCardIdsForPlayer = $state(generateValidCardSelection(PLAYER_BOARD_SIZE));

	let dbInstance = null;
	let unsubscribeSnapshot = null;

	const LOG_CATEGORIES = [
		{type: 'all', label: 'Todas as operações'},
		{type: LOG_OPERATION_TYPE.DB_INITIALIZED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.DB_INITIALIZED]},
		{type: LOG_OPERATION_TYPE.CARDS_INITIALIZED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.CARDS_INITIALIZED]},
		{type: LOG_OPERATION_TYPE.PLAYER_INITIALIZED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.PLAYER_INITIALIZED]},
		{type: LOG_OPERATION_TYPE.SESSION_STARTED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.SESSION_STARTED]},
		{type: LOG_OPERATION_TYPE.EVENT_OCCURRED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.EVENT_OCCURRED]},
		{type: LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.SUBCOLLECTIONS_UPDATED]},
		{type: LOG_OPERATION_TYPE.BOARD_COMPLETED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.BOARD_COMPLETED]},
		{type: LOG_OPERATION_TYPE.SESSION_FINISHED, label: LOG_OPERATION_LABELS[LOG_OPERATION_TYPE.SESSION_FINISHED]}
	];

	function showFeedback(message, type = 'info') {
		feedbackMessage = message;
		feedbackType = type;
	}

	let isAdminAuthenticated = $derived(
		Boolean(connectedAdmin?.adminId && connectedAdmin?.authToken)
	);

	let hasRegisteredAdmin = $derived(
		serverHasRegisteredAdmin || knownAdminOperators.length >= MAX_ADMIN_OPERATORS
	);

	let soleRegisteredAdmin = $derived(knownAdminOperators[0] ?? null);

	let adminPasswdTrimmedLen = $derived(adminPasswdInput.trim().length);

	let clientAdminValidation = $derived(
		validateAdminRegistration({
			adminName: adminNameInput,
			passwd: adminPasswdInput
		})
	);

	function restoreConnectedAdmin() {
		if (typeof window === 'undefined' || !window.localStorage) return;
		try {
			const raw = window.localStorage.getItem(ADMIN_AUTH_STORAGE_KEY);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed?.adminId && parsed?.authToken) {
					connectedAdmin = parsed;
					adminNameInput = parsed.adminName ?? '';
					return;
				}
			}
		} catch {
			// Ignora falha de leitura de localStorage
		}
		connectedAdmin = null;
	}

	function persistConnectedAdmin(adminObj) {
		connectedAdmin = adminObj;
		if (typeof window === 'undefined' || !window.localStorage) return;
		try {
			if (!adminObj) {
				window.localStorage.removeItem(ADMIN_AUTH_STORAGE_KEY);
			} else {
				window.localStorage.setItem(ADMIN_AUTH_STORAGE_KEY, JSON.stringify(adminObj));
			}
		} catch {
			// Ignora falha de escrita em localStorage
		}
	}

	async function refreshKnownAdminOperators() {
		if (!dbInstance) return;
		try {
			knownAdminOperators = await dbInstance.listAdminOperators();
		} catch {
			// Ignora erro de listagem local/remota
		}
		try {
			const res = await fetch('/api/bingo/admin');
			if (res.ok) {
				const meta = await res.json();
				serverHasRegisteredAdmin = Boolean(meta?.hasRegisteredAdmin);
			}
		} catch {
			// Mantém o estado local caso o endpoint não responda
		}
	}

	async function verifyStoredAdminSession() {
		if (!connectedAdmin?.adminId || !connectedAdmin?.authToken) return false;
		try {
			const res = await fetch('/api/bingo/admin', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					action: 'verify',
					adminId: connectedAdmin.adminId,
					authToken: connectedAdmin.authToken,
					existingAdmins: knownAdminOperators
				})
			});
			const data = await res.json();
			if (!res.ok || !data?.valid) {
				persistConnectedAdmin(null);
				showFeedback(
					'Sessão administrativa expirada ou inválida. Autentique-se novamente para operar o torneio.',
					'info'
				);
				return false;
			}
			return true;
		} catch {
			return Boolean(connectedAdmin?.adminId && connectedAdmin?.authToken);
		}
	}

	function openAdminIdentityModal(mode) {
		const resolvedMode =
			mode ?? (hasRegisteredAdmin ? 'reaccess' : 'register');
		adminDialogMode = resolvedMode;
		adminDialogServerError = '';
		adminPasswdInput = '';
		if (connectedAdmin?.adminName && !adminNameInput.trim()) {
			adminNameInput = connectedAdmin.adminName;
		} else if (soleRegisteredAdmin?.adminName && !adminNameInput.trim() && resolvedMode === 'reaccess') {
			adminNameInput = soleRegisteredAdmin.adminName;
		}
		showAdminIdentityDialog = true;
	}

	async function ensureAdminAuthorized(actionDesc = 'realizar esta operação administrativa') {
		if (!isAdminAuthenticated) {
			openAdminIdentityModal(hasRegisteredAdmin ? 'reaccess' : 'register');
			showFeedback(
				`Autenticação obrigatória: identifique-se como administrador/operador (senha mínima de ${ADMIN_MIN_PASSWD_LEN} caracteres) para ${actionDesc}.`,
				'error'
			);
			return false;
		}
		const valid = await verifyStoredAdminSession();
		if (!valid) {
			openAdminIdentityModal('reaccess');
			return false;
		}
		return true;
	}

	async function handleSubmitAdminIdentityDialog(event) {
		event?.preventDefault();
		if (!dbInstance) return;

		adminDialogServerError = '';
		const cleanName = adminNameInput.trim();
		const cleanPasswd = adminPasswdInput.trim();

		if (!cleanName) {
			adminDialogServerError = 'Informe um nome válido de administrador/operador.';
			return;
		}

		if (cleanPasswd.length < ADMIN_MIN_PASSWD_LEN) {
			adminDialogServerError = `A senha do administrador/operador deve conter pelo menos ${ADMIN_MIN_PASSWD_LEN} caracteres.`;
			return;
		}

		if (adminDialogMode === 'register' && !clientAdminValidation.valid) {
			adminDialogServerError =
				clientAdminValidation.error ??
				`A senha do administrador/operador deve conter pelo menos ${ADMIN_MIN_PASSWD_LEN} caracteres.`;
			return;
		}

		adminDialogSubmitting = true;
		try {
			await refreshKnownAdminOperators();
			const existingMatch =
				knownAdminOperators.find(
					(adm) =>
						adm?.adminName &&
						adm.adminName.trim().toLowerCase() === cleanName.toLowerCase()
				) ?? null;

			if (
				adminDialogMode === 'register' &&
				knownAdminOperators.length >= MAX_ADMIN_OPERATORS &&
				!existingMatch
			) {
				adminDialogServerError = ADMIN_ALREADY_REGISTERED_ERR_MSG;
				return;
			}

			const response = await fetch('/api/bingo/admin', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					action: adminDialogMode === 'reaccess' ? 'reaccess' : 'register',
					adminId: existingMatch?.adminId ?? null,
					adminName: cleanName,
					passwd: cleanPasswd,
					existingAdmins: knownAdminOperators,
					storedCredentials:
						existingMatch?.credentials ??
						(connectedAdmin?.adminName?.trim().toLowerCase() === cleanName.toLowerCase()
							? connectedAdmin.credentials
							: null)
				})
			});

			const payload = await response.json();
			if (!response.ok || !payload?.ok) {
				adminDialogServerError =
					payload?.error || 'Falha ao autenticar administrador/operador.';
				return;
			}

			await dbInstance.upsertAdminOperator({
				adminId: payload.adminId,
				adminName: payload.adminName,
				credentials: payload.credentials ?? existingMatch?.credentials ?? null
			});
			await refreshKnownAdminOperators();

			persistConnectedAdmin({
				adminId: payload.adminId,
				adminName: payload.adminName,
				role: 'admin',
				authToken: payload.authToken,
				credentials: payload.credentials ?? existingMatch?.credentials ?? null
			});

			showAdminIdentityDialog = false;
			adminPasswdInput = '';
			showFeedback(
				adminDialogMode === 'reaccess'
					? `Operador '${payload.adminName}' reacessado com sucesso via autenticação criptografada!`
					: `Administrador/operador '${payload.adminName}' registrado e autenticado com sucesso e segurança!`,
				'success'
			);
		} catch (err) {
			adminDialogServerError =
				err?.message || 'Falha ao comunicar com o servidor de autenticação administrativa.';
		} finally {
			adminDialogSubmitting = false;
		}
	}

	function handleDisconnectAdmin() {
		persistConnectedAdmin(null);
		adminPasswdInput = '';
		showFeedback(
			'Sessão de administrador/operador encerrada localmente. Use "Reacessar painel com senha" quando quiser operar novamente.',
			'info'
		);
	}

	function connectDatabase() {
		if (unsubscribeSnapshot) {
			unsubscribeSnapshot();
			unsubscribeSnapshot = null;
		}

		const cleanSessionId = (sessionId || DEFAULT_SESSION_ID).trim() || DEFAULT_SESSION_ID;
		dbInstance = createBingoDatabase({
			sessionId: cleanSessionId,
			useLocalFallback: forceLocalMode || !isFirebaseConfigured
		});

		unsubscribeSnapshot = dbInstance.subscribe(
			async (nextSnap) => {
				const prevLogCount = snapshot.logs.length;
				snapshot = nextSnap;
				if (autoScrollLog && logContainerEl && nextSnap.logs.length > prevLogCount) {
					await tick();
					if (!logOrderNewestFirst && logContainerEl) {
						logContainerEl.scrollTop = logContainerEl.scrollHeight;
					} else if (logOrderNewestFirst && logContainerEl) {
						logContainerEl.scrollTop = 0;
					}
				}
			},
			(err) => {
				showFeedback(
					`Erro no listener Firestore (${err.message}). Alternando para modo local de contingência.`,
					'error'
				);
				if (!forceLocalMode) {
					forceLocalMode = true;
					connectDatabase();
				}
			}
		);
	}

	onMount(() => {
		restoreConnectedAdmin();
		connectDatabase();
		refreshKnownAdminOperators();
		verifyStoredAdminSession();
		return () => {
			if (unsubscribeSnapshot) unsubscribeSnapshot();
		};
	});

	async function handleInitDb(overwrite = false, initialStatus = SESSION_STATUS.LOBBY) {
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized('inicializar ou sobrescrever o banco da sessão'))) return;
		busyAction = overwrite ? 'reinit_db' : initialStatus === SESSION_STATUS.CREATED ? 'create_session' : 'init_db';
		try {
			const res = await dbInstance.init({
				thresholdDistanceMeters: Number(thresholdDistanceMeters) || 1550,
				overwrite,
				initialStatus
			});
			if (res.initialized) {
				showFeedback(
					overwrite
						? `Banco e catálogo reinicializados para a sessão '${res.sessionId}' (status: ${initialStatus.toUpperCase()}).`
						: `Sessão '${res.sessionId}' e subcoleção 'carding' inicializadas com status '${initialStatus.toUpperCase()}'.`,
					'success'
				);
			} else {
				showFeedback(
					`A sessão '${res.sessionId}' já estava inicializada. Use "Reinicializar DB" para sobrescrever.`,
					'info'
				);
			}
		} catch (err) {
			showFeedback(`Falha ao inicializar DB: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleStartSession() {
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized('iniciar a sessão do torneio'))) return;
		busyAction = 'start_session';
		try {
			if (!snapshot.initialized) {
				await dbInstance.init({
					thresholdDistanceMeters: Number(thresholdDistanceMeters) || 1550,
					overwrite: false
				});
			}
			const res = await dbInstance.startSession();
			showFeedback(
				`Torneio iniciado manualmente! Status atual da sessão '${res.sessionId}': ${res.status.toUpperCase()}.`,
				'success'
			);
		} catch (err) {
			showFeedback(`Erro ao iniciar sessão: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleFinishSession() {
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized('encerrar a sessão do torneio'))) return;
		busyAction = 'finish_session';
		try {
			const res = await dbInstance.finishSession();
			showFeedback(
				`Torneio encerrado manualmente pelo administrador! Status: ${res.status.toUpperCase()}.`,
				'success'
			);
		} catch (err) {
			showFeedback(`Erro ao encerrar sessão: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleReturnToLobby() {
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized('retornar a sessão ao lobby'))) return;
		busyAction = 'lobby_session';
		try {
			const res = await dbInstance.updateSessionStatus(SESSION_STATUS.LOBBY, {
				reason: 'manual_admin_reopen_lobby'
			});
			showFeedback(`Sessão '${res.sessionId}' retornada ao estado LOBBY.`, 'info');
		} catch (err) {
			showFeedback(`Erro ao alterar status para lobby: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleRecordEvent(cardId) {
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized(`registrar a ocorrência #${cardId}`))) return;
		busyAction = `event_${cardId}`;
		try {
			if (!snapshot.initialized) {
				await dbInstance.init({
					thresholdDistanceMeters: Number(thresholdDistanceMeters) || 1550,
					overwrite: false
				});
			}
			const res = await dbInstance.recordOccurringEvent(cardId);
			const card = snapshot.cards.find((c) => c.id === cardId);
			showFeedback(
				`Ocorrência #${cardId} (${card?.alias ?? cardId}) registrada! Status da sessão: ${res.status.toUpperCase()}.`,
				'success'
			);
		} catch (err) {
			showFeedback(`Erro ao registrar ocorrência #${cardId}: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	function toggleCardForPlayer(cardId) {
		if (!isAdminAuthenticated) {
			openAdminIdentityModal('register');
			return;
		}
		const currentSet = new Set(selectedCardIdsForPlayer);
		if (currentSet.has(cardId)) {
			currentSet.delete(cardId);
		} else {
			if (currentSet.size >= PLAYER_BOARD_SIZE) {
				showFeedback(
					`Cada cartela deve conter exatamente ${PLAYER_BOARD_SIZE} itens. Desmarque um item antes de selecionar outro.`,
					'info'
				);
				return;
			}
			currentSet.add(cardId);
		}
		selectedCardIdsForPlayer = Array.from(currentSet).sort((a, b) => a - b);
	}

	function randomizePlayerCards() {
		if (!isAdminAuthenticated) {
			openAdminIdentityModal('register');
			return;
		}
		selectedCardIdsForPlayer = generateValidCardSelection(PLAYER_BOARD_SIZE, snapshot.cards);
	}

	async function handleInitPlayer(event) {
		event?.preventDefault();
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized('inicializar jogador e cartela'))) return;

		const cleanId = newPlayerId.trim();
		const cleanName = newPlayerName.trim();
		if (!cleanId || !cleanName) {
			showFeedback('Informe o ID e o nome do jogador/equipe.', 'error');
			return;
		}

		busyAction = 'init_player';
		try {
			if (!snapshot.initialized) {
				await dbInstance.init({
					thresholdDistanceMeters: Number(thresholdDistanceMeters) || 1550,
					overwrite: false
				});
			}

			await dbInstance.initPlayer({
				playerId: cleanId,
				playerName: cleanName,
				selectedCardIds: selectedCardIdsForPlayer
			});

			showFeedback(
				`Jogador '${cleanName}' (${cleanId}) e sua cartela de 10 itens foram inicializados com sucesso!`,
				'success'
			);

			const nextIndex = snapshot.results.length + 1;
			newPlayerId = `equipe_${String(nextIndex).padStart(2, '0')}`;
			newPlayerName = `Equipe Ratoeira #${nextIndex}`;
			selectedCardIdsForPlayer = generateValidCardSelection(PLAYER_BOARD_SIZE, snapshot.cards);
		} catch (err) {
			showFeedback(`Erro ao inicializar jogador: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	async function handleSeedDemoPlayers() {
		if (!dbInstance) return;
		if (!(await ensureAdminAuthorized('gerar equipes de demonstração'))) return;
		busyAction = 'seed_demo_players';
		try {
			if (!snapshot.initialized) {
				await dbInstance.init({
					thresholdDistanceMeters: Number(thresholdDistanceMeters) || 1550,
					overwrite: false
				});
			}

			const demoRoster = REGISTERED_TOURNAMENT_TEAMS.slice(0, 3).map((team) => ({
				playerId: team.id,
				playerName: team.name,
				participantType: PARTICIPANT_TYPE.TEAM,
				teamId: team.id
			}));

			for (const demo of demoRoster) {
				const randomBoard = generateValidCardSelection(PLAYER_BOARD_SIZE, snapshot.cards);
				await dbInstance.initPlayer({
					playerId: demo.playerId,
					playerName: demo.playerName,
					participantType: demo.participantType,
					teamId: demo.teamId,
					selectedCardIds: randomBoard
				});
			}

			showFeedback(
				'3 jogadores com cartelas de demonstração inicializados nas subcoleções results e scores!',
				'success'
			);
		} catch (err) {
			showFeedback(`Erro ao inicializar jogadores de demonstração: ${err.message}`, 'error');
		} finally {
			busyAction = '';
		}
	}

	function formatTimestamp(logEntry) {
		const rawMs = logEntry?.timestampMs;
		const rawIso = logEntry?.timestampIso;
		const date = rawMs ? new Date(rawMs) : rawIso ? new Date(rawIso) : null;
		if (!date || Number.isNaN(date.getTime())) {
			return 'Timestamp pendente';
		}
		const dd = String(date.getDate()).padStart(2, '0');
		const mm = String(date.getMonth() + 1).padStart(2, '0');
		const yyyy = date.getFullYear();
		const hh = String(date.getHours()).padStart(2, '0');
		const min = String(date.getMinutes()).padStart(2, '0');
		const ss = String(date.getSeconds()).padStart(2, '0');
		const mmm = String(date.getMilliseconds()).padStart(3, '0');
		return `${dd}/${mm}/${yyyy} ${hh}:${min}:${ss}.${mmm}`;
	}

	async function exportLogsAsJson() {
		if (typeof window === 'undefined') return;
		if (!(await ensureAdminAuthorized('exportar os logs de auditoria'))) return;
		const payload = JSON.stringify(snapshot.logs, null, 2);
		const blob = new Blob([payload], {type: 'application/json'});
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `mousetrapbingo-logs-${snapshot.sessionId}-${Date.now()}.json`;
		a.click();
		URL.revokeObjectURL(url);
	}

	let playerSelectionValidation = $derived(
		validateCardSelection(selectedCardIdsForPlayer, snapshot.cards)
	);

	let occurringSet = $derived(new Set(snapshot.session?.occurringEventIds ?? []));

	let excludedByOccurringSet = $derived.by(() => {
		const excluded = new Set();
		for (const card of snapshot.cards) {
			if (occurringSet.has(card.id)) {
				for (const exId of card.cardexcludes ?? []) {
					excluded.add(exId);
				}
			}
		}
		return excluded;
	});

	let cardPlayerCountMap = $derived.by(() => {
		const counts = new Map();
		for (const card of snapshot.cards) {
			counts.set(card.id, 0);
		}
		for (const res of snapshot.results) {
			if (!Array.isArray(res.cardStates)) continue;
			res.cardStates.forEach((state, cardId) => {
				if (state !== CARD_STATE.NOT_IN_BOARD) {
					counts.set(cardId, (counts.get(cardId) ?? 0) + 1);
				}
			});
		}
		return counts;
	});

	let logCountsByType = $derived.by(() => {
		const counts = {all: snapshot.logs.length};
		for (const cat of LOG_CATEGORIES) {
			if (cat.type !== 'all') counts[cat.type] = 0;
		}
		for (const entry of snapshot.logs) {
			counts[entry.type] = (counts[entry.type] ?? 0) + 1;
		}
		return counts;
	});

	let filteredLogs = $derived.by(() => {
		const q = logSearchQuery.trim().toLowerCase();
		const filtered = snapshot.logs.filter((entry) => {
			if (selectedLogType !== 'all' && entry.type !== selectedLogType) {
				return false;
			}
			if (!q) return true;
			const haystack = `${entry.label} ${entry.message} ${JSON.stringify(entry.details ?? {})}`.toLowerCase();
			return haystack.includes(q);
		});
		return logOrderNewestFirst ? [...filtered].reverse() : filtered;
	});

	let resultByPlayerId = $derived.by(() => {
		const map = new Map();
		for (const r of snapshot.results) {
			map.set(r.playerId, r);
		}
		return map;
	});
</script>

<div class="admin-shell">
	<header class="topbar">
		<div class="brand">
			<div class="brand-badge">🏁 ADMIN</div>
			<div>
				<h1>Mousetrap Racing Bingo — Painel de Administração do Torneio</h1>
				<p class="subtitle">
					Controle manual de sessão, catálogo de ocorrências, estado das subcoleções e auditoria
					contínua de operações com timestamps.
				</p>
			</div>
		</div>

		<div class="status-cluster">
			<a href="/" class="btn btn-sm btn-outline" style="text-decoration: none;">
				🎯 Visão do participante (SPA)
			</a>
			<a href="/history" class="btn btn-sm btn-outline" style="text-decoration: none;">
				📜 Sessões anteriores
			</a>

			<div class="persistence-pill {snapshot.persistenceMode === 'firestore' ? 'firestore' : 'local'}">
				<span class="dot"></span>
				{#if snapshot.persistenceMode === 'firestore'}
				Firestore conectado
				{:else}
				Modo local (fallback/localStorage)
				{/if}
			</div>

			<div class="session-status-badge status-{snapshot.initialized
					? snapshot.session?.status ?? 'lobby'
					: 'uninitialized'}">
				{#if !snapshot.initialized}
				SESSÃO NÃO INICIALIZADA
				{:else if snapshot.session?.status === SESSION_STATUS.LIVE}
				● TORNEIO EM ANDAMENTO (LIVE)
				{:else if snapshot.session?.status === SESSION_STATUS.FINISHED}
				■ TORNEIO ENCERRADO (FINISHED)
				{:else if snapshot.session?.status === SESSION_STATUS.CREATED}
				◌ SESSÃO CRIADA (AGUARDANDO LOBBY)
				{:else}
				◐ AGUARDANDO NO LOBBY (LOBBY)
				{/if}
			</div>
		</div>
	</header>

	<!-- BARRA DE IDENTIDADE E AUTENTICAÇÃO DO ADMINISTRADOR/OPERADOR -->
	<nav class="admin-auth-bar" aria-label="Autenticação do Administrador e Operador">
		<div class="admin-auth-info">
			{#if isAdminAuthenticated && connectedAdmin}
			<div class="connected-admin-badge">
				<span class="admin-role-tag">🛡️ OPERADOR AUTENTICADO</span>
				<strong>{connectedAdmin.adminName}</strong>
				<code class="admin-id-pill">{connectedAdmin.adminId}</code>
			</div>
			{:else}
			<span class="unauth-warning-pill">
				🔒 Modo somente leitura — autentique-se com senha de no mínimo {ADMIN_MIN_PASSWD_LEN} caracteres para
				operar
			</span>
			{/if}
		</div>

		<div class="admin-auth-actions">
			{#if isAdminAuthenticated}
			<button type="button" class="btn btn-sm btn-outline" onclick={()=> openAdminIdentityModal('reaccess')}
				>
				🔄 Trocar de operador
			</button>
			<button type="button" class="btn btn-sm btn-danger-outline" onclick={handleDisconnectAdmin}>
				Sair
			</button>
			{:else}
			{#if !hasRegisteredAdmin}
			<button type="button" class="btn btn-sm btn-primary" onclick={()=> openAdminIdentityModal('register')}
				>
				🔐 Cadastrar único operador
			</button>
			{/if}
			<button type="button" class="btn btn-sm {hasRegisteredAdmin ? 'btn-primary' : 'btn-secondary'}"
				onclick={()=> openAdminIdentityModal('reaccess')}
				>
				🔄 Reabrir painel com senha
			</button>
			{/if}
		</div>
	</nav>

	{#if !isAdminAuthenticated}
	<section class="card-panel admin-auth-prompt-card" aria-labelledby="heading-admin-auth-prompt">
		<div>
			<h2 id="heading-admin-auth-prompt">
				🔐 Identifique-se como administrador/operador do bingo
			</h2>
			<p class="panel-desc">
				Todas as operações de controle de sessão, registro de ocorrências e inicialização de
				jogadores exigem autenticação criptografada em armazenamento (<code>AES-256-GCM</code> +
				<code>scrypt</code> + token <code>HMAC-SHA256</code>) com senha mínima de
				<strong>{ADMIN_MIN_PASSWD_LEN} caracteres</strong>. Para preservar a integridade do jogo, é
				permitido o cadastro de <strong>apenas {MAX_ADMIN_OPERATORS} administrador(es)/operador(es)</strong> no
				banco de dados.
			</p>
		</div>
		<div class="admin-auth-prompt-buttons">
			{#if !hasRegisteredAdmin}
			<button type="button" class="btn btn-primary" onclick={()=> openAdminIdentityModal('register')}
				>
				➕ Cadastrar único operador
			</button>
			{/if}
			<button type="button" class="btn {hasRegisteredAdmin ? 'btn-primary' : 'btn-secondary'}" onclick={()=>
				openAdminIdentityModal('reaccess')}
				>
				🔑 Já sou o operador — reabrir com senha
			</button>
		</div>
	</section>
	{/if}

	{#if feedbackMessage}
	<div class="alert alert-{feedbackType}" role="status">
		<span>{feedbackMessage}</span>
		<button type="button" class="alert-close" onclick={()=> (feedbackMessage = '')}>✕</button>
	</div>
	{/if}

	{#if snapshot.completedPlayers.length > 0}
	<div class="bingo-banner">
		<div class="bingo-icon">🏆</div>
		<div>
			<strong>FECHAMENTO DE CARTELA REGISTRADO ({PLAYER_BOARD_SIZE}/{PLAYER_BOARD_SIZE} ITENS)!</strong>
			<p>
				Vencedor(es) com cartela fechada:
				{snapshot.completedPlayers.map((p) => `${p.playerName} (${p.playerId})`).join(', ')}
			</p>
		</div>
	</div>
	{/if}

	<!-- SEÇÃO 1: CONTROLES MANUAIS DO TORNEIO (REQUISITO FUNCIONAL A) -->
	<section class="card-panel control-panel" aria-labelledby="heading-controls">
		<div class="panel-header">
			<div>
				<h2 id="heading-controls">1. Controle manual da sessão e inicialização do banco</h2>
				<p class="panel-desc">
					Inicie ou encerre o torneio manualmente e gerencie o ciclo de vida do documento
					<code>bingo/{snapshot.sessionId}</code>.
				</p>
			</div>

			<div class="session-config-inline">
				<label>
					<span>Sessão (<code>sessionId</code>)</span>
					<input type="text" bind:value={sessionId} onchange={connectDatabase} placeholder="default" />
				</label>
				<label>
					<span>Limiar distância (m)</span>
					<input type="number" bind:value={thresholdDistanceMeters} min="1" step="10" />
				</label>
				{#if isFirebaseConfigured}
				<label class="checkbox-inline">
					<input type="checkbox" bind:checked={forceLocalMode} onchange={connectDatabase} />
					<span>Forçar modo local</span>
				</label>
				{/if}
			</div>
		</div>

		<div class="manual-actions-grid">
			<div class="actions-segment">
				<div class="actions-section-divider" role="separator">
					<span>LOBBY</span>
				</div>
				<div class="actions-segment-buttons">
					<button type="button" class="btn btn-outline" disabled={!isAdminAuthenticated || busyAction !=='' }
						onclick={()=>
						handleInitDb(true, SESSION_STATUS.CREATED)}
						>
						◌ Criar sessão em espera (pré-lobby)
					</button>

					<button type="button" class="btn btn-secondary" disabled={!isAdminAuthenticated || busyAction !==''
						} onclick={()=>
						handleInitDb(false, SESSION_STATUS.LOBBY)}
						>
						🗄️ Inicializar DB e ativar lobby (LOBBY)
					</button>
				</div>
			</div>

			<div class="actions-segment">
				<div class="actions-section-divider" role="separator">
					<span>PARTIDA</span>
				</div>
				<div class="actions-segment-buttons">
					<button type="button" class="btn btn-start" disabled={!isAdminAuthenticated || busyAction !=='' ||
						snapshot.session?.status===SESSION_STATUS.LIVE} onclick={handleStartSession}>
						▶ Iniciar torneio manualmente (LIVE)
					</button>

					<button type="button" class="btn btn-finish" disabled={!isAdminAuthenticated || busyAction !=='' ||
						!snapshot.initialized || snapshot.session?.status===SESSION_STATUS.FINISHED}
						onclick={handleFinishSession}>
						⏹ Encerrar torneio manualmente (FINISHED)
					</button>
				</div>
			</div>

			<div class="actions-segment">
				<div class="actions-section-divider" role="separator">
					<span>AH SH1T, HERE WE GO AGAIN</span>
				</div>
				<div class="actions-segment-buttons">
					<button type="button" class="btn btn-outline" disabled={!isAdminAuthenticated || busyAction !=='' ||
						!snapshot.initialized || snapshot.session?.status===SESSION_STATUS.LOBBY}
						onclick={handleReturnToLobby}>
						↺ Retornar ao lobby
					</button>

					<button type="button" class="btn btn-danger-outline" disabled={!isAdminAuthenticated || busyAction
						!=='' } onclick={()=>
						handleInitDb(true)}
						>
						♻️ Reinicializar DB (sobrescrever)
					</button>
				</div>
			</div>
		</div>

		<div class="metrics-strip">
			<div class="metric-box">
				<span class="metric-label">Documento da sessão</span>
				<strong class="metric-value">bingo/{snapshot.sessionId}</strong>
			</div>
			<div class="metric-box">
				<span class="metric-label">Status atual</span>
				<strong class="metric-value">{snapshot.session?.status?.toUpperCase() ?? 'NÃO CRIADO'}</strong>
			</div>
			<div class="metric-box">
				<span class="metric-label">Cartas no catálogo (carding)</span>
				<strong class="metric-value">{snapshot.cards.length}/{TOTAL_BINGO_CARDS}</strong>
			</div>
			<div class="metric-box">
				<span class="metric-label">Jogadores/Cartelas (results e scores)</span>
				<strong class="metric-value">{snapshot.results.length}</strong>
			</div>
			<div class="metric-box">
				<span class="metric-label">Ocorrências registradas</span>
				<strong class="metric-value">{occurringSet.size}/{TOTAL_BINGO_CARDS}</strong>
			</div>
			<div class="metric-box">
				<span class="metric-label">Operações no log</span>
				<strong class="metric-value">{snapshot.logs.length}</strong>
			</div>
		</div>
	</section>

	<!-- SEÇÃO 2: LOG CONTÍNUO DE OPERAÇÕES COM TIMESTAMPS (REQUISITO FUNCIONAL B) -->
	<section class="card-panel log-panel" aria-labelledby="heading-logs">
		<div class="panel-header">
			<div>
				<h2 id="heading-logs">
					2. Visualização contínua do log de operações realizadas (com timestamps)
				</h2>
				<p class="panel-desc">
					Monitoramento em tempo real da subcoleção <code>bingo/{snapshot.sessionId}/logs</code> cobrindo
					todas as operações do torneio.
				</p>
			</div>

			<div class="log-toolbar-actions">
				<label class="checkbox-inline">
					<input type="checkbox" bind:checked={logOrderNewestFirst} />
					<span>Mais recentes no topo</span>
				</label>
				<label class="checkbox-inline">
					<input type="checkbox" bind:checked={autoScrollLog} />
					<span>Auto-scroll</span>
				</label>
				<button type="button" class="btn btn-sm btn-outline" disabled={!isAdminAuthenticated ||
					snapshot.logs.length===0} onclick={exportLogsAsJson}>
					⬇ Exportar JSON ({snapshot.logs.length})
				</button>
			</div>
		</div>

		<div class="log-filters">
			<div class="category-chips" role="tablist" aria-label="Filtrar logs por categoria de operação">
				{#each LOG_CATEGORIES as cat}
				<button type="button" class="chip {selectedLogType === cat.type ? 'active' : ''} chip-{cat.type}"
					onclick={()=> (selectedLogType = cat.type)}
					>
					<span>{cat.label}</span>
					<span class="chip-count">{logCountsByType[cat.type] ?? 0}</span>
				</button>
				{/each}
			</div>

			<div class="log-search">
				<input type="search" bind:value={logSearchQuery}
					placeholder="Filtrar logs por texto, ID de carta, jogador ou documento..." />
			</div>
		</div>

		<div class="log-stream" bind:this={logContainerEl} aria-live="polite">
			{#if filteredLogs.length === 0}
			<div class="empty-log-state">
				<p>Nenhuma operação registrada para o filtro selecionado.</p>
				<small>
					Clique em <strong>"Inicializar DB e catálogo"</strong> ou
					<strong>"Iniciar torneio manualmente"</strong> acima para registrar as primeiras operações
					com timestamp.
				</small>
			</div>
			{:else}
			{#each filteredLogs as entry (entry.id)}
			<article class="log-entry log-type-{entry.type}">
				<div class="log-meta">
					<span class="log-seq">#{String(entry.seq ?? 0).padStart(3, '0')}</span>
					<time class="log-timestamp" datetime={entry.timestampIso} title={entry.timestampIso}>
						🕒 {formatTimestamp(entry)}
					</time>
					<span class="log-badge badge-{entry.type}">
						{entry.label ?? LOG_OPERATION_LABELS[entry.type] ?? entry.type}
					</span>
				</div>

				<div class="log-body">
					<p class="log-message">{entry.message}</p>
					{#if entry.details && Object.keys(entry.details).length > 0}
					<details class="log-details">
						<summary>Inspecionar metadados/documentos atualizados</summary>
						<pre>{JSON.stringify(entry.details, null, 2)}</pre>
					</details>
					{/if}
				</div>
			</article>
			{/each}
			{/if}
		</div>
	</section>

	<div class="two-col-grid">
		<!-- SEÇÃO 3: CATÁLOGO DE CARTAS E REGISTRO DE OCORRÊNCIAS DO BINGO -->
		<section class="card-panel" aria-labelledby="heading-cards">
			<div class="panel-header">
				<div>
					<h2 id="heading-cards">
						3. Catálogo de ocorrências do bingo (<code>carding</code>)
					</h2>
					<p class="panel-desc">
						Registre ocorrências previstas durante a competição de carrinhos-ratoeira. O registro
						atualiza automaticamente <code>occurringEventIds</code>, <code>results</code> e
						<code>scores</code>.
					</p>
				</div>
			</div>

			<div class="cards-catalog-list">
				{#each snapshot.cards as card (card.id)}
				{@const isOccurred = occurringSet.has(card.id)}
				{@const isExcludedByOccurred = excludedByOccurringSet.has(card.id)}
				{@const playersCount = cardPlayerCountMap.get(card.id) ?? 0}
				<div class="catalog-card-item {isOccurred ? 'occurred' : ''} {isExcludedByOccurred && !isOccurred
							? 'excluded-warning'
							: ''}">
					<div class="catalog-card-top">
						<div class="catalog-card-id-group">
							<span class="card-id-pill">#{card.id}</span>
							<code class="card-alias">{card.alias}</code>
							{#if card.cardexcludes?.length > 0}
							<span class="excludes-tag" title="Mutuamente exclusiva com a(s) carta(s) indicada(s)">
								Exclui: #{card.cardexcludes.join(', #')}
							</span>
							{/if}
						</div>

						<span class="players-holding-pill" title="Jogadores com este evento na cartela">
							👥 {playersCount} cartela(s)
						</span>
					</div>

					<p class="catalog-card-text">{card.guireptext}</p>

					<div class="catalog-card-footer">
						{#if isOccurred}
						<span class="occurred-status">✓ Ocorrência já registrada na sessão</span>
						{:else if isExcludedByOccurred}
						<span class="conflict-warning-text">
							⚠️ Conflita com evento mutuamente exclusivo já ocorrido
						</span>
						{:else}
						<span class="pending-status">Aguardando ocorrência</span>
						{/if}

						<button type="button" class="btn btn-sm {isOccurred ? 'btn-outline' : 'btn-primary'}"
							disabled={!isAdminAuthenticated || busyAction !=='' } onclick={()=>
							handleRecordEvent(card.id)}
							>
							{#if isOccurred}
							Re-sincronizar ocorrência #{card.id}
							{:else}
							⚡ Registrar ocorrência #{card.id}
							{/if}
						</button>
					</div>
				</div>
				{/each}
			</div>
		</section>

		<!-- SEÇÃO 4: INICIALIZAÇÃO DE JOGADORES / CARTELAS E PLACAR EM TEMPO REAL -->
		<div class="right-column-stack">
			<section class="card-panel" aria-labelledby="heading-leaderboard">
				<div class="panel-header">
					<div>
						<h2 id="heading-leaderboard">
							4. Placar e cartelas dos jogadores (<code>scores</code> e <code>results</code>)
						</h2>
						<p class="panel-desc">
							Acompanhamento em tempo real das subcoleções <code>scores</code> e
							<code>results</code> (reivindicação de Bingo ao marcar o {PLAYER_BOARD_SIZE}º acerto).
						</p>
					</div>

					<button type="button" class="btn btn-sm btn-secondary" disabled={!isAdminAuthenticated || busyAction
						!=='' } onclick={handleSeedDemoPlayers}>
						+ Gerar 3 equipes de teste
					</button>
				</div>

				{#if snapshot.leaderboard.length === 0}
				<div class="empty-box">
					<p>Nenhum jogador inicializado nesta sessão ainda.</p>
					<small>
						Use o botão <strong>"+ Gerar 3 equipes de teste"</strong> ou o formulário abaixo para
						inicializar jogadores e cartelas.
					</small>
				</div>
				{:else}
				<div class="leaderboard-list">
					{#each snapshot.leaderboard as entry, idx (entry.playerId)}
					{@const playerResult = resultByPlayerId.get(entry.playerId)}
					{@const isWinner =
					Boolean(entry.bingoClaimed) ||
					(snapshot.session?.status === SESSION_STATUS.FINISHED &&
					entry.eventsMatchedSoFar >= PLAYER_BOARD_SIZE)}
					{@const isScoreTied =
					(idx > 0 && snapshot.leaderboard[idx - 1]?.eventsMatchedSoFar === entry.eventsMatchedSoFar) ||
					(idx + 1 < snapshot.leaderboard.length &&
					snapshot.leaderboard[idx + 1]?.eventsMatchedSoFar === entry.eventsMatchedSoFar)}
					{@const tieProfile = extractParticipantTiebreakerProfile(entry)}
					{@const formattedDecisiveEpoch = formatRelativeMarkingEpoch(tieProfile.decisiveEpochMs)}
					<div class="player-score-card {isWinner ? 'player-bingo' : ''}">
						<div class="player-score-header">
							<div class="player-rank-info">
								<span class="rank-badge">#{idx + 1}</span>
								<div>
									<strong>{entry.playerName}</strong>
									<code class="player-id-code">{entry.playerId}</code>
									{#if formattedDecisiveEpoch}
									<span
										class="admin-tiebreak-tag {isScoreTied ? 'tied-active' : ''}"
										title="Epoch decisiva em tiebreakerBoardMarkings[10]: {tieProfile.decisiveEpochMs} ms desde inicialização do DB">
										⏱ {isScoreTied ? `Desempate: ${formattedDecisiveEpoch}` : formattedDecisiveEpoch}
									</span>
									{/if}
								</div>
							</div>

							<div class="score-counter-group">
								{#if isWinner}
								<span class="bingo-pill">🏆 BINGO FECHADO!</span>
								{/if}
								<span class="score-fraction">
									{entry.eventsMatchedSoFar}/{PLAYER_BOARD_SIZE}
								</span>
							</div>
						</div>

						<div class="progress-bar-track">
							<div class="progress-bar-fill {isWinner ? 'fill-bingo' : ''}" style="width: {Math.min(
											100,
											Math.round((entry.eventsMatchedSoFar / PLAYER_BOARD_SIZE) * 100)
										)}%"></div>
						</div>

						{#if playerResult && Array.isArray(playerResult.cardStates)}
						{@const playerMarkedSet = new Set(playerResult.markedCardIds ?? [])}
						{@const playerPrematureSet = new Set(playerResult.prematureMarkedCardIds ?? [])}
						{@const playerSelectedSlots = extractBoardSelectionFromStates(playerResult.cardStates).selectedCardIds}
						{@const playerTiebreaker = normalizeTiebreakerBoardMarkings(playerResult.tiebreakerBoardMarkings, PLAYER_BOARD_SIZE)}
						{@const prematureOccurredIds = playerSelectedSlots.filter((cId) => playerMarkedSet.has(cId) && occurringSet.has(cId) && (playerPrematureSet.has(cId) || playerResult.cardStates[cId] === CARD_STATE.UNMARKED))}
						<div class="board-states-strip"
							title="Estado das 20 cartas em results/{entry.playerId}.cardStates">
							{#each playerResult.cardStates as state, cardId}
							{#if state !== CARD_STATE.NOT_IN_BOARD}
							{@const cardMarked = playerMarkedSet.has(cardId)}
							{@const cardOccurred = occurringSet.has(cardId)}
							{@const isPrematureOccurred = state !== CARD_STATE.MATCHED && cardMarked && cardOccurred}
							{@const slotIdx = playerSelectedSlots.indexOf(cardId)}
							{@const slotEpoch = slotIdx >= 0 && state === CARD_STATE.MATCHED ? playerTiebreaker[slotIdx] : null}
							{@const slotEpochFormatted = formatRelativeMarkingEpoch(slotEpoch)}
							<span class="board-chip {state === CARD_STATE.MATCHED
														? 'chip-matched'
														: isPrematureOccurred
															? 'chip-premature-occurred'
															: cardOccurred
																? 'chip-occurred-unmarked'
																: cardMarked
																	? 'chip-marked-pending'
																	: 'chip-unmarked'}" title="Carta #{cardId}{slotIdx >= 0 ? ` (slot ${slotIdx})` : ''}: {state === CARD_STATE.MATCHED
														? 'Acerto validado — ocorreu e foi marcada após a ocorrência (1)'
														: isPrematureOccurred
															? 'Marcação precoce SEM EFEITO — marcada antes da ocorrência do evento (0); requer desmarcar e remarcar pelo participante'
															: cardOccurred
																? 'Ocorreu na sessão, ainda não marcada pelo participante (0)'
																: cardMarked
																	? 'Marcação precoce (sem efeito) — evento ainda não ocorreu na sessão (0)'
																	: 'Na cartela, aguardando (0)'}{slotEpochFormatted ? ` • Epoch: ${slotEpochFormatted} (${slotEpoch} ms)` : ''}">
								#{cardId} {state === CARD_STATE.MATCHED
									? '✓'
									: isPrematureOccurred
										? '⚠️'
										: cardOccurred
											? '⚡'
											: cardMarked
												? '📌'
												: ''}
							</span>
							{/if}
							{/each}
						</div>
						{#if prematureOccurredIds.length > 0}
						<small class="admin-premature-note">
							⚠️ Marcação precoce sem efeito em evento já ocorrido:
							<strong>{prematureOccurredIds.map((id) => `#${id}`).join(', ')}</strong>
							(o participante precisa desmarcar e marcar novamente para validar).
						</small>
						{/if}
						{/if}
					</div>
					{/each}
				</div>
				{/if}
			</section>

			<section class="card-panel" aria-labelledby="heading-init-player">
				<div class="panel-header">
					<div>
						<h2 id="heading-init-player">5. Inicializar jogador e cartela (<code>initPlayer</code>)</h2>
						<p class="panel-desc">
							Cria documentos sincronizados em <code>results/&#123;playerId&#125;</code> (20 posições:
							10 na cartela e 10 iguais a <code>-1</code>) e <code>scores/&#123;playerId&#125;</code>.
						</p>
					</div>
				</div>

				<form class="init-player-form" onsubmit={handleInitPlayer}>
					<div class="form-row">
						<label>
							<span>ID do jogador (<code>playerId</code>)</span>
							<input type="text" bind:value={newPlayerId} disabled={!isAdminAuthenticated} required
								placeholder="equipe_01" />
						</label>
						<label>
							<span>Nome da equipe/jogador</span>
							<input type="text" bind:value={newPlayerName} disabled={!isAdminAuthenticated} required
								placeholder="Equipe Ratoeira Turbo" />
						</label>
					</div>

					<div class="board-selector-header">
						<span>
							Cartas selecionadas para a cartela:
							<strong>{selectedCardIdsForPlayer.length}/{PLAYER_BOARD_SIZE}</strong>
						</span>
						<button type="button" class="btn btn-sm btn-outline" disabled={!isAdminAuthenticated}
							onclick={randomizePlayerCards}>
							🎲 Sortear 10 cartas válidas
						</button>
					</div>

					{#if !playerSelectionValidation.valid}
					<div class="validation-error">
						Conflito de exclusão mútua (<code>cardexcludes</code>) entre as cartas:
						{playerSelectionValidation.conflicts.map(([a, b]) => `#${a} vs #${b}`).join(', ')}
					</div>
					{/if}

					<div class="mini-cards-grid">
						{#each snapshot.cards as card (card.id)}
						{@const isSelected = selectedCardIdsForPlayer.includes(card.id)}
						<button type="button" class="mini-card-btn {isSelected ? 'selected' : ''}"
							disabled={!isAdminAuthenticated} onclick={()=>
							toggleCardForPlayer(card.id)}
							title={card.guireptext}
							>
							<span class="mini-id">#{card.id}</span>
							<span class="mini-alias">{card.alias}</span>
						</button>
						{/each}
					</div>

					<button type="submit" class="btn btn-primary btn-full" disabled={!isAdminAuthenticated || busyAction
						!=='' || selectedCardIdsForPlayer.length !==PLAYER_BOARD_SIZE ||
						!playerSelectionValidation.valid}>
						➕ Inicializar jogador e cartela no banco
					</button>
				</form>
			</section>
		</div>
	</div>

	<!-- DIÁLOGO MODAL DE AUTENTICAÇÃO DE ADMINISTRADOR / OPERADOR (SENHA >= 12 CARACTERES) -->
	{#if showAdminIdentityDialog}
	<div class="modal-backdrop" role="presentation">
		<div class="identity-dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-admin-identity-title">
			<div class="dialog-header">
				<div>
					<h2 id="dialog-admin-identity-title">
						{adminDialogMode === 'reaccess'
						? '🔑 Reabrir Painel de Administração/Operação'
						: '🔐 Identificação de administrador/operador do bingo'}
					</h2>
					<p class="dialog-subtitle">
						Nome de operador e senha criptografados em armazenamento.
					</p>
				</div>
				<button type="button" class="dialog-close" aria-label="Fechar diálogo" onclick={()=>
					(showAdminIdentityDialog = false)}
					>
					✕
				</button>
			</div>

			<div class="dialog-mode-tabs">
				<button type="button"
					class="mode-tab {((!hasRegisteredAdmin) && (adminDialogMode === 'register')) ? 'active' : ''}"
					disabled={hasRegisteredAdmin} onclick={()=> {
					adminDialogMode = 'register';
					adminDialogServerError = '';
					}}
					>
					➕ Cadastrar único operador
				</button>
				<button type="button" class="mode-tab {adminDialogMode === 'reaccess' ? 'active' : ''}" onclick={()=> {
					adminDialogMode = 'reaccess';
					adminDialogServerError = '';
					}}
					>
					🔑 Reabrir operador único
				</button>
			</div>

			<div class="admin-security-note" role="note">
				<strong>🛡️ Credencial operacional única (limite: {MAX_ADMIN_OPERATORS} operador[es])</strong>
				<p>
					Segue o mesmo padrão criptográfico aplicado aos participantes do bingo, exigindo
					<strong>no mínimo {ADMIN_MIN_PASSWD_LEN} caracteres</strong> na senha secreta e permitindo a
					manipulação de <strong>apenas {MAX_ADMIN_OPERATORS} administrador(es)/operador(es)</strong> no banco
					de
					dados.
					{#if hasRegisteredAdmin}
					O operador único já está cadastrado — novos nomes de operador estão vedados.
					{/if}
				</p>
			</div>

			<form class="dialog-form" onsubmit={handleSubmitAdminIdentityDialog}>
				<div class="field-group">
					<label for="admin-operator-name">
						Nome do administrador/operador:
					</label>
					<input id="admin-operator-name" type="text" bind:value={adminNameInput} oninput={()=>
					(adminDialogServerError = '')}
					placeholder="Ex.: Operador Chefe Mousetrap"
					required
					/>
				</div>

				<div class="field-group">
					<label for="admin-operator-passwd">
						Senha secreta (mínimo {ADMIN_MIN_PASSWD_LEN} caracteres — criptografada no armazenamento):
					</label>
					<input id="admin-operator-passwd" type="password" bind:value={adminPasswdInput} oninput={()=>
					(adminDialogServerError = '')}
					placeholder="Digite uma senha com pelo menos {ADMIN_MIN_PASSWD_LEN} caracteres"
					required
					minlength={ADMIN_MIN_PASSWD_LEN}
					/>

					{#if adminPasswdTrimmedLen > 0 && adminPasswdTrimmedLen < ADMIN_MIN_PASSWD_LEN} <label
						for="admin-operator-passwd" class="passwd-error-label" role="alert">
						Erro: a senha do administrador/operador deve conter pelo menos {ADMIN_MIN_PASSWD_LEN}
						caracteres ({adminPasswdTrimmedLen}/{ADMIN_MIN_PASSWD_LEN}).
						</label>
						{:else if adminPasswdTrimmedLen >= ADMIN_MIN_PASSWD_LEN}
						<label for="admin-operator-passwd" class="passwd-ok-label">
							✓ Comprimento mínimo de {ADMIN_MIN_PASSWD_LEN} caracteres atendido ({adminPasswdTrimmedLen}
							caracteres).
						</label>
						{:else}
						<small class="field-hint">
							Guarde sua senha: ela protege o acesso às operações administrativas em todas as sessões do
							bingo.
						</small>
						{/if}
				</div>

				{#if adminDialogServerError}
				<div class="dialog-error-box" role="alert">
					{adminDialogServerError}
				</div>
				{/if}

				<div class="dialog-actions">
					<button type="button" class="btn btn-outline" onclick={()=> (showAdminIdentityDialog = false)}
						>
						Cancelar
					</button>
					<button type="submit" class="btn btn-primary" disabled={adminDialogSubmitting ||
						adminNameInput.trim().length===0 || adminPasswdTrimmedLen < ADMIN_MIN_PASSWD_LEN}>
						{#if adminDialogSubmitting}
						Processando ação...
						{:else if adminDialogMode === 'reaccess'}
						🔑 Autenticar e reabrir painel
						{:else}
						🔐 Confirmar e criptografar operador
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
		background-color: #0f172a;
		color: #f8fafc;
		line-height: 1.5;
	}

	.admin-shell {
		width: 100%;
		max-width: 1440px;
		margin: 0 auto;
		padding:
			clamp(0.85rem, 2.2vw, 1.5rem)
			max(clamp(0.75rem, 2.5vw, 1.5rem), env(safe-area-inset-right, 0px))
			max(clamp(1.75rem, 3.5vw, 2.5rem), env(safe-area-inset-bottom, 0px))
			max(clamp(0.75rem, 2.5vw, 1.5rem), env(safe-area-inset-left, 0px));
		display: flex;
		flex-direction: column;
		gap: clamp(0.95rem, 2.2vw, 1.5rem);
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
		padding: clamp(0.95rem, 2vw, 1.25rem) clamp(0.95rem, 2.4vw, 1.5rem);
	}

	.brand {
		display: flex;
		align-items: center;
		gap: 1rem;
		min-width: 0;
	}

	.brand-badge {
		background: #f59e0b;
		color: #0f172a;
		font-weight: 800;
		font-size: 0.85rem;
		padding: 0.5rem 0.75rem;
		border-radius: 8px;
		letter-spacing: 0.05em;
		white-space: nowrap;
		flex-shrink: 0;
	}

	h1 {
		margin: 0;
		font-size: clamp(1.05rem, 2.2vw, 1.35rem);
		font-weight: 700;
		line-height: 1.3;
		color: #f8fafc;
		overflow-wrap: anywhere;
	}

	.subtitle {
		margin: 0.25rem 0 0;
		font-size: 0.875rem;
		color: #94a3b8;
	}

	.status-cluster {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		flex-wrap: wrap;
		flex: 1 1 auto;
		width: 100%;
	}

	.persistence-pill {
		margin-left: auto;
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.8rem;
		font-weight: 600;
		padding: 0.4rem 0.75rem;
		border-radius: 999px;
		border: 1px solid #475569;
		background: #1e293b;
	}

	.persistence-pill .dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
	}

	.persistence-pill.firestore .dot {
		background: #22c55e;
		box-shadow: 0 0 8px #22c55e;
	}

	.persistence-pill.local .dot {
		background: #38bdf8;
		box-shadow: 0 0 8px #38bdf8;
	}

	.session-status-badge {
		font-size: 0.85rem;
		font-weight: 700;
		padding: 0.5rem 1rem;
		border-radius: 8px;
		letter-spacing: 0.03em;
	}

	.status-uninitialized,
	.status-created {
		background: #334155;
		color: #cbd5e1;
	}

	.status-lobby {
		background: rgba(245, 158, 11, 0.2);
		color: #fbbf24;
		border: 1px solid rgba(245, 158, 11, 0.4);
	}

	.status-live {
		background: rgba(34, 197, 94, 0.2);
		color: #4ade80;
		border: 1px solid rgba(34, 197, 94, 0.5);
	}

	.status-finished {
		background: rgba(239, 68, 68, 0.2);
		color: #f87171;
		border: 1px solid rgba(239, 68, 68, 0.5);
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
			calc(0.85rem + env(safe-area-inset-top, 0px))
			max(1.25rem, env(safe-area-inset-right, 0px))
			1.2rem
			max(1.25rem, env(safe-area-inset-left, 0px));
		border-radius: 0 0 10px 10px;
		font-size: 0.9rem;
		font-weight: 500;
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

	.bingo-banner {
		display: flex;
		align-items: center;
		gap: 1rem;
		background: linear-gradient(90deg, rgba(234, 179, 8, 0.25), rgba(34, 197, 94, 0.2));
		border: 2px solid #eab308;
		border-radius: 12px;
		padding: clamp(0.85rem, 2vw, 1rem) clamp(0.95rem, 2.4vw, 1.5rem);
		overflow-wrap: anywhere;
	}

	.bingo-icon {
		font-size: 2rem;
		flex-shrink: 0;
	}

	.bingo-banner p {
		margin: 0.2rem 0 0;
		color: #fef08a;
	}

	.card-panel {
		background: #1e293b;
		border: 1px solid #334155;
		border-radius: 12px;
		padding: clamp(0.95rem, 2vw, 1.25rem) clamp(0.95rem, 2.4vw, 1.5rem);
		display: flex;
		flex-direction: column;
		gap: 1rem;
		min-width: 0;
		max-width: 100%;
	}

	.panel-header {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: flex-start;
		gap: 1rem;
	}

	.panel-header>div {
		min-width: 0;
		overflow-wrap: anywhere;
	}

	h2 {
		margin: 0;
		font-size: clamp(0.98rem, 1.8vw, 1.1rem);
		font-weight: 700;
		color: #f1f5f9;
	}

	.panel-desc {
		margin: 0.25rem 0 0;
		font-size: 0.85rem;
		color: #94a3b8;
	}

	.session-config-inline {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: 0.75rem;
	}

	.session-config-inline label {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.75rem;
		color: #cbd5e1;
	}

	input[type='text'],
	input[type='number'],
	input[type='search'] {
		background: #0f172a;
		border: 1px solid #475569;
		color: #f8fafc;
		padding: 0.45rem 0.7rem;
		border-radius: 6px;
		font-size: 0.875rem;
	}

	.checkbox-inline {
		display: inline-flex !important;
		flex-direction: row !important;
		align-items: center;
		gap: 0.4rem;
		font-size: 0.82rem;
		color: #cbd5e1;
		cursor: pointer;
	}

	.manual-actions-grid {
		display: flex;
		flex-direction: column;
		gap: 1.1rem;
		width: 100%;
	}

	.actions-segment {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
		width: 100%;
	}

	.actions-section-divider {
		display: flex;
		align-items: center;
		width: 100%;
		gap: 0.85rem;
		color: #38bdf8;
		font-size: 0.76rem;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	.actions-section-divider::before,
	.actions-section-divider::after {
		content: '';
		flex: 1 1 0%;
		height: 1px;
		background-color: #38bdf8;
	}

	.actions-section-divider span {
		white-space: normal;
		text-align: center;
		overflow-wrap: anywhere;
	}

	.actions-segment-buttons {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 0.75rem;
		width: 100%;
	}

	.btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.4rem;
		font-weight: 600;
		font-size: 0.875rem;
		padding: 0.65rem 1.1rem;
		border-radius: 8px;
		border: 1px solid transparent;
		cursor: pointer;
		transition: all 0.15s ease;
	}

	.btn:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.btn-sm {
		padding: 0.4rem 0.75rem;
		font-size: 0.8rem;
	}

	.btn-full {
		width: 100%;
	}

	.btn-start {
		background: #16a34a;
		color: #ffffff;
	}

	.btn-start:hover:not(:disabled) {
		background: #15803d;
	}

	.btn-finish {
		background: #dc2626;
		color: #ffffff;
	}

	.btn-finish:hover:not(:disabled) {
		background: #b91c1c;
	}

	.btn-primary {
		background: #2563eb;
		color: #ffffff;
	}

	.btn-primary:hover:not(:disabled) {
		background: #1d4ed8;
	}

	.btn-secondary {
		background: #334155;
		color: #f8fafc;
		border-color: #475569;
	}

	.btn-secondary:hover:not(:disabled) {
		background: #475569;
	}

	.btn-outline {
		background: transparent;
		color: #cbd5e1;
		border-color: #475569;
	}

	.btn-outline:hover:not(:disabled) {
		background: #334155;
	}

	.btn-danger-outline {
		background: transparent;
		color: #fca5a5;
		border-color: rgba(239, 68, 68, 0.5);
	}

	.btn-danger-outline:hover:not(:disabled) {
		background: rgba(239, 68, 68, 0.15);
	}

	.metrics-strip {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr));
		gap: 0.75rem;
		padding-top: 0.5rem;
		border-top: 1px solid #334155;
	}

	.metric-box {
		background: #0f172a;
		border: 1px solid #1e293b;
		border-radius: 8px;
		padding: 0.65rem 0.85rem;
		display: flex;
		flex-direction: column;
		min-width: 0;
	}

	.metric-label {
		font-size: 0.72rem;
		color: #94a3b8;
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}

	.metric-value {
		font-size: 1rem;
		color: #f8fafc;
		margin-top: 0.15rem;
		overflow-wrap: anywhere;
	}

	.log-toolbar-actions {
		display: flex;
		align-items: center;
		gap: 1rem;
		flex-wrap: wrap;
	}

	.log-filters {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.category-chips {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
	}

	.chip {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		background: #0f172a;
		border: 1px solid #334155;
		color: #cbd5e1;
		padding: 0.35rem 0.7rem;
		border-radius: 999px;
		font-size: 0.78rem;
		cursor: pointer;
	}

	.chip.active {
		background: #3b82f6;
		border-color: #60a5fa;
		color: #ffffff;
		font-weight: 600;
	}

	.chip-count {
		background: rgba(255, 255, 255, 0.12);
		padding: 0.05rem 0.4rem;
		border-radius: 999px;
		font-size: 0.72rem;
	}

	.log-search input {
		width: 100%;
		box-sizing: border-box;
	}

	.log-stream {
		background: #090d16;
		border: 1px solid #334155;
		border-radius: 10px;
		padding: 0.85rem;
		max-height: 400px;
		max-height: min(400px, 55dvh);
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		font-family: 'JetBrains Mono', 'Fira Code', Consolas, monospace;
		min-width: 0;
		max-width: 100%;
	}

	.empty-log-state {
		text-align: center;
		padding: 2rem 1rem;
		color: #94a3b8;
		font-family: inherit;
	}

	.log-entry {
		background: #111827;
		border-left: 4px solid #64748b;
		border-radius: 6px;
		padding: 0.65rem 0.85rem;
		font-size: 0.82rem;
		min-width: 0;
		max-width: 100%;
	}

	.log-type-session_started {
		border-left-color: #22c55e;
	}

	.log-type-db_initialized {
		border-left-color: #38bdf8;
	}

	.log-type-player_initialized {
		border-left-color: #a855f7;
	}

	.log-type-cards_initialized {
		border-left-color: #818cf8;
	}

	.log-type-event_occurred {
		border-left-color: #f59e0b;
	}

	.log-type-subcollections_updated {
		border-left-color: #64748b;
	}

	.log-type-board_completed {
		border-left-color: #eab308;
		background: rgba(234, 179, 8, 0.1);
	}

	.log-type-session_finished {
		border-left-color: #ef4444;
	}

	.log-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.6rem;
		margin-bottom: 0.35rem;
	}

	.log-seq {
		color: #64748b;
		font-weight: 700;
	}

	.log-timestamp {
		color: #93c5fd;
		background: rgba(30, 58, 138, 0.35);
		padding: 0.1rem 0.45rem;
		border-radius: 4px;
		font-size: 0.78rem;
	}

	.log-badge {
		font-size: 0.72rem;
		font-weight: 700;
		text-transform: uppercase;
		padding: 0.12rem 0.5rem;
		border-radius: 4px;
		background: #1e293b;
		color: #e2e8f0;
	}

	.badge-session_started {
		background: rgba(34, 197, 94, 0.2);
		color: #4ade80;
	}

	.badge-db_initialized {
		background: rgba(56, 189, 248, 0.2);
		color: #38bdf8;
	}

	.badge-player_initialized {
		background: rgba(168, 85, 247, 0.2);
		color: #c084fc;
	}

	.badge-cards_initialized {
		background: rgba(129, 140, 248, 0.2);
		color: #a5b4fc;
	}

	.badge-event_occurred {
		background: rgba(245, 158, 11, 0.2);
		color: #fbbf24;
	}

	.badge-subcollections_updated {
		background: rgba(148, 163, 184, 0.2);
		color: #cbd5e1;
	}

	.badge-board_completed {
		background: rgba(234, 179, 8, 0.3);
		color: #fde047;
	}

	.badge-session_finished {
		background: rgba(239, 68, 68, 0.25);
		color: #fca5a5;
	}

	.log-body {
		min-width: 0;
		max-width: 100%;
	}

	.log-message {
		margin: 0;
		color: #f1f5f9;
		font-family:
			'Inter',
			-apple-system,
			BlinkMacSystemFont,
			sans-serif;
		font-size: 0.875rem;
		overflow-wrap: anywhere;
	}

	.log-details {
		margin-top: 0.4rem;
		font-size: 0.75rem;
		color: #94a3b8;
		min-width: 0;
		max-width: 100%;
	}

	.log-details summary {
		cursor: pointer;
		user-select: none;
	}

	.log-details pre {
		margin: 0.4rem 0 0;
		padding: 0.6rem;
		background: #090d16;
		border-radius: 6px;
		max-width: 100%;
		overflow-x: auto;
		-webkit-overflow-scrolling: touch;
		color: #cbd5e1;
	}

	.two-col-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
		gap: 1.5rem;
		align-items: start;
		width: 100%;
	}

	@media (orientation: portrait), (max-width: 1080px) {
		.two-col-grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	.right-column-stack {
		display: flex;
		flex-direction: column;
		gap: 1.5rem;
		min-width: 0;
		max-width: 100%;
	}

	.cards-catalog-list {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
		max-height: 760px;
		max-height: min(760px, 78dvh);
		overflow-y: auto;
		padding-right: 0.25rem;
	}

	.catalog-card-item {
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 10px;
		padding: 0.85rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.catalog-card-item.occurred {
		border-color: #22c55e;
		background: rgba(34, 197, 94, 0.08);
	}

	.catalog-card-item.excluded-warning {
		border-color: rgba(245, 158, 11, 0.45);
	}

	.catalog-card-top {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.catalog-card-id-group {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.card-id-pill {
		background: #334155;
		color: #f8fafc;
		font-weight: 700;
		font-size: 0.78rem;
		padding: 0.15rem 0.5rem;
		border-radius: 6px;
	}

	.card-alias {
		color: #38bdf8;
		font-size: 0.82rem;
	}

	.excludes-tag {
		font-size: 0.72rem;
		background: rgba(245, 158, 11, 0.15);
		color: #fbbf24;
		padding: 0.1rem 0.45rem;
		border-radius: 4px;
	}

	.players-holding-pill {
		font-size: 0.75rem;
		color: #94a3b8;
	}

	.catalog-card-text {
		margin: 0;
		font-size: 0.88rem;
		color: #e2e8f0;
	}

	.catalog-card-footer {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-top: 0.25rem;
	}

	.occurred-status {
		font-size: 0.8rem;
		font-weight: 600;
		color: #4ade80;
	}

	.conflict-warning-text {
		font-size: 0.78rem;
		color: #fbbf24;
	}

	.pending-status {
		font-size: 0.78rem;
		color: #64748b;
	}

	.empty-box {
		text-align: center;
		padding: 1.5rem;
		background: #0f172a;
		border-radius: 8px;
		color: #94a3b8;
	}

	.leaderboard-list {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.player-score-card {
		background: #0f172a;
		border: 1px solid #334155;
		border-radius: 10px;
		padding: 0.85rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}

	.player-score-card.player-bingo {
		border-color: #eab308;
		background: rgba(234, 179, 8, 0.08);
	}

	.player-score-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.player-rank-info {
		display: flex;
		align-items: center;
		gap: 0.65rem;
		min-width: 0;
		flex: 1 1 auto;
		overflow-wrap: anywhere;
	}

	.rank-badge {
		background: #1e293b;
		border: 1px solid #475569;
		font-weight: 700;
		font-size: 0.8rem;
		padding: 0.25rem 0.5rem;
		border-radius: 6px;
	}

	.player-id-code {
		display: block;
		font-size: 0.75rem;
		color: #94a3b8;
	}

	.admin-tiebreak-tag {
		display: inline-block;
		margin-top: 0.15rem;
		font-size: 0.72rem;
		color: #93c5fd;
		font-variant-numeric: tabular-nums;
	}

	.admin-tiebreak-tag.tied-active {
		color: #fde047;
		font-weight: 700;
	}

	.score-counter-group {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.bingo-pill {
		background: #eab308;
		color: #0f172a;
		font-size: 0.72rem;
		font-weight: 800;
		padding: 0.2rem 0.5rem;
		border-radius: 999px;
	}

	.score-fraction {
		font-size: 1rem;
		font-weight: 800;
		color: #f8fafc;
	}

	.progress-bar-track {
		height: 8px;
		background: #1e293b;
		border-radius: 999px;
		overflow: hidden;
	}

	.progress-bar-fill {
		height: 100%;
		background: #3b82f6;
		transition: width 0.25s ease;
	}

	.progress-bar-fill.fill-bingo {
		background: #22c55e;
	}

	.board-states-strip {
		display: flex;
		flex-wrap: wrap;
		gap: 0.35rem;
	}

	.board-chip {
		font-size: 0.72rem;
		padding: 0.15rem 0.45rem;
		border-radius: 4px;
		font-weight: 600;
	}

	.chip-matched {
		background: rgba(34, 197, 94, 0.2);
		color: #4ade80;
		border: 1px solid rgba(34, 197, 94, 0.4);
	}

	.chip-premature-occurred {
		background: rgba(244, 63, 94, 0.2);
		color: #fda4af;
		border: 1px solid rgba(244, 63, 94, 0.48);
	}

	.admin-premature-note {
		display: block;
		margin-top: 0.35rem;
		font-size: 0.75rem;
		color: #fda4af;
	}

	.chip-occurred-unmarked {
		background: rgba(245, 158, 11, 0.18);
		color: #fbbf24;
		border: 1px solid rgba(245, 158, 11, 0.4);
	}

	.chip-marked-pending {
		background: rgba(56, 189, 248, 0.16);
		color: #7dd3fc;
		border: 1px solid rgba(56, 189, 248, 0.35);
	}

	.chip-unmarked {
		background: #1e293b;
		color: #94a3b8;
		border: 1px solid #334155;
	}

	.init-player-form {
		display: flex;
		flex-direction: column;
		gap: 0.85rem;
	}

	.form-row {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.75rem;
	}

	.form-row label {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		font-size: 0.8rem;
		color: #cbd5e1;
	}

	.board-selector-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem;
		font-size: 0.85rem;
	}

	.validation-error {
		background: rgba(239, 68, 68, 0.18);
		border: 1px solid rgba(239, 68, 68, 0.45);
		color: #fca5a5;
		padding: 0.5rem 0.75rem;
		border-radius: 6px;
		font-size: 0.8rem;
	}

	.mini-cards-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 125px), 1fr));
		gap: 0.4rem;
	}

	.mini-card-btn {
		background: #0f172a;
		border: 1px solid #334155;
		color: #94a3b8;
		border-radius: 6px;
		padding: 0.4rem 0.5rem;
		font-size: 0.75rem;
		text-align: left;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 0.35rem;
		overflow: hidden;
	}

	.mini-card-btn.selected {
		background: rgba(37, 99, 235, 0.25);
		border-color: #3b82f6;
		color: #f8fafc;
		font-weight: 600;
	}

	.mini-id {
		color: #38bdf8;
		font-weight: 700;
	}

	.mini-alias {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* BARRA E MODAL DE AUTENTICAÇÃO DO ADMINISTRADOR / OPERADOR */
	.admin-auth-bar {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 0.85rem;
		background: #1e293b;
		border: 1px solid #334155;
		border-radius: 12px;
		padding: 0.75rem 1.25rem;
	}

	.admin-auth-info,
	.admin-auth-actions {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		flex-wrap: wrap;
	}

	.connected-admin-badge {
		display: inline-flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.55rem;
		max-width: 100%;
		background: #0f172a;
		border: 1px solid #f59e0b;
		padding: 0.35rem 0.8rem;
		border-radius: 8px;
		font-size: 0.84rem;
		overflow-wrap: anywhere;
	}

	.admin-role-tag {
		font-size: 0.72rem;
		font-weight: 800;
		color: #fbbf24;
		letter-spacing: 0.04em;
	}

	.admin-id-pill {
		font-size: 0.75rem;
		color: #94a3b8;
	}

	.unauth-warning-pill {
		font-size: 0.83rem;
		font-weight: 600;
		color: #fde68a;
		background: rgba(245, 158, 11, 0.14);
		border: 1px solid rgba(245, 158, 11, 0.4);
		padding: 0.38rem 0.8rem;
		border-radius: 8px;
	}

	.admin-auth-prompt-card {
		border-color: #f59e0b;
		background: linear-gradient(135deg, rgba(120, 53, 15, 0.28), #1e293b);
		flex-direction: row;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
	}

	.admin-auth-prompt-buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
	}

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
		z-index: 1500;
	}

	.identity-dialog {
		background: #1e293b;
		border: 1px solid #475569;
		border-radius: 14px;
		width: min(100%, 580px);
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

	.admin-security-note {
		background: rgba(245, 158, 11, 0.12);
		border: 1px solid rgba(245, 158, 11, 0.45);
		border-radius: 10px;
		padding: 0.85rem 1rem;
		font-size: 0.82rem;
		color: #fef3c7;
	}

	.admin-security-note p {
		margin: 0.3rem 0 0;
		line-height: 1.45;
	}

	.dialog-form {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.field-group {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.field-group label {
		font-size: 0.83rem;
		font-weight: 600;
		color: #e2e8f0;
	}

	.field-group input[type='text'],
	.field-group input[type='password'] {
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

	.passwd-error-label {
		display: block;
		margin-top: 0.2rem;
		font-size: 0.8rem !important;
		font-weight: 700 !important;
		color: #f87171 !important;
		background: rgba(239, 68, 68, 0.14);
		border: 1px solid rgba(239, 68, 68, 0.45);
		padding: 0.4rem 0.65rem;
		border-radius: 6px;
	}

	.passwd-ok-label {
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

	/* ========================================================================= */
	/* RESPONSIVIDADE MULTI-ORIENTAÇÃO (PORTRAIT & LANDSCAPE — CHECKPOINT 5.1)   */
	/* ========================================================================= */
	@media (orientation: portrait) {
		.cards-catalog-list {
			max-height: min(560px, 65dvh);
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

		.status-cluster {
			justify-content: flex-start;
		}

		.persistence-pill {
			margin-left: 0;
		}

		.admin-auth-prompt-card {
			flex-direction: column;
			align-items: stretch;
		}

		.form-row {
			grid-template-columns: 1fr;
		}
	}

	@media (max-width: 640px) {
		.brand {
			flex-direction: column;
			align-items: flex-start;
			gap: 0.65rem;
		}

		.status-cluster {
			flex-direction: column;
			align-items: stretch;
			gap: 0.55rem;
		}

		.status-cluster .btn,
		.persistence-pill,
		.session-status-badge {
			width: 100%;
			justify-content: center;
			text-align: center;
		}

		.admin-auth-bar {
			flex-direction: column;
			align-items: stretch;
		}

		.admin-auth-info,
		.admin-auth-actions,
		.admin-auth-prompt-buttons {
			width: 100%;
		}

		.unauth-warning-pill,
		.connected-admin-badge {
			width: 100%;
			justify-content: center;
			text-align: center;
		}

		.admin-auth-actions .btn,
		.admin-auth-prompt-buttons .btn {
			flex: 1 1 100%;
			width: 100%;
		}

		.bingo-banner {
			flex-direction: column;
			align-items: flex-start;
			gap: 0.6rem;
		}

		.session-config-inline {
			width: 100%;
		}

		.session-config-inline label:not(.checkbox-inline) {
			flex: 1 1 100%;
			width: 100%;
		}

		.session-config-inline input[type='text'],
		.session-config-inline input[type='number'] {
			width: 100%;
		}

		.actions-segment-buttons .btn {
			flex: 1 1 100%;
			width: 100%;
		}

		.log-toolbar-actions {
			width: 100%;
		}

		.log-toolbar-actions .btn {
			flex: 1 1 100%;
			width: 100%;
		}

		.panel-header>.btn {
			width: 100%;
		}
	}

	@media (max-width: 520px) {
		.metrics-strip {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}

		.catalog-card-footer .btn,
		.board-selector-header .btn {
			width: 100%;
		}

		.dialog-mode-tabs {
			grid-template-columns: 1fr;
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
		.metrics-strip {
			grid-template-columns: 1fr;
		}
	}

	@media (orientation: landscape) and (max-height: 600px) {
		.admin-shell {
			padding-top: 0.65rem;
			padding-bottom: 1.5rem;
			gap: 0.8rem;
		}

		.topbar,
		.admin-auth-bar,
		.card-panel {
			padding: 0.75rem 1rem;
		}

		.log-stream {
			max-height: min(240px, 46dvh);
		}

		.cards-catalog-list {
			max-height: min(300px, 56dvh);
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

		.admin-security-note {
			max-height: 26dvh;
			overflow-y: auto;
			padding: 0.65rem 0.85rem;
		}
	}
</style>
