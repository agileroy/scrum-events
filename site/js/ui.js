// Interface du jeu. Reçoit un « store » (Firebase en production, mémoire pour la démo)
// et le paquet de cartes ; tout calcul passe par game-core.js.

import {
  MAX_PLAYERS, TIMER_CHOICES, VERDICT_LABELS, TRAP, frenchTypography, explanationFor, normalizeCode, cellLabel, answersLabel,
  isTrap, boardState, fullDeckPlan, dealFullDeck, answerGrid, expectedCells, occupiedBefore, resolvePlacement, choiceLabel,
  isValidCode, deckStats, maxCardsPerPlayer, clampCardsPerPlayer, nextPlayer, playedCounts, resultList, secondsLeft,
  teamScore, playerScores, podium, mistakes, formatPercent, asList, verdict, shuffle, drawTrainingDeck, breakdown, weakestGroup, orderWithTraps,
  GAME_MODES, GAME_MODE_LABELS, EVENT_LABELS, challengeBounds, challengeAnswers, challengeProgress, challengeRanking, challengePodium,
  challengeTeamScore, challengeCardStats, challengeResults, challengeStart, formatDuration,
} from './game-core.js?v=__VERSION__';
import { createGrid } from './grid.js?v=__VERSION__';
import { activePlayers, isConnected, effectiveCardsPerPlayer, effectiveChallengeCount, gameMode, hostReactions } from './game-store.js?v=__VERSION__';

const NAME_STORAGE_KEY = 'scrum-events.name';
/** Choix « tout le paquet » du formateur, propre à son navigateur et à sa salle (avant le lancement). */
const fullDeckKey = (roomCode) => `scrum-events.full-deck.${roomCode}`;
const SCREENS = ['status', 'home', 'host-lobby', 'player-lobby', 'game', 'challenge-host', 'end', 'message'];

const $ = (id) => document.getElementById(id);

function showScreen(name) {
  for (const screen of SCREENS) $(`screen-${screen}`).hidden = screen !== name;
  document.body.dataset.screen = name;
}

export function showFatal(message) {
  showScreen('status');
  $('status-text').textContent = message;
  $('status-text').classList.add('is-error');
}

function showMessage(title, text) {
  showScreen('message');
  $('message-title').textContent = title;
  $('message-text').textContent = text;
}

function readStored(key) {
  try { return localStorage.getItem(key) ?? ''; } catch { return ''; }
}
function store(key, value) {
  try { localStorage.setItem(key, value); } catch { /* stockage indisponible */ }
}

function text(tag, content, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = content;
  return node;
}

function setTypo(node, value) {
  node.textContent = frenchTypography(value ?? '');
}

/** Boîte de confirmation ; renvoie true si l'utilisateur confirme. */
function confirmAction(title, message, okLabel) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = message;
  $('confirm-ok').textContent = okLabel;
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    dialog.returnValue = 'cancel';
    dialog.showModal();
  });
}

function qrSvg(url, label) {
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true, alt: `QR code : ${label}` });
  } catch {
    return '';
  }
}

function formatSeconds(total) {
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

/** Score en toutes lettres : « 3 justes, 1 faux ». */
function scoreWords(score) {
  return `${score.right} juste${score.right > 1 ? 's' : ''}, ${score.wrong} faux`;
}

export async function startApp(gameStore, { deck, cards }) {
  // `cards` : les exemplaires du paquet (une carte à plusieurs bonnes cases en plusieurs exemplaires).
  const cardsById = Object.fromEntries(cards.map((card) => [card.id, card]));
  const cardIds = cards.map((card) => card.id);
  const stats = deckStats(cards);   // nombre d'exemplaires et de pièges
  const params = new URLSearchParams(location.search);
  let code = isValidCode(normalizeCode(params.get('salle'))) ? normalizeCode(params.get('salle')) : null;
  let room = null;
  let roomLoaded = false;
  let stopWatching = null;
  let everConnected = false;
  let localSelection = null;     // sélection en cours du joueur actif (avant l'aller-retour serveur)
  let localSelectionSeq = null;
  let lastRevealedSeq = null;
  const inFlight = new Set();
  let busy = false;

  // Sans service temps réel, seul l'entraînement seul reste disponible.
  const OFFLINE_MESSAGE = 'Service temps réel injoignable : vérifiez votre connexion et rechargez la page. L\'entraînement seul reste disponible.';
  let offline = false;
  try {
    await gameStore.start();
  } catch (error) {
    console.error('Connexion refusée :', error?.code ?? error);
    offline = true;
  }
  const uid = gameStore.uid;

  if (!offline) gameStore.onConnection((connected) => {
    everConnected ||= connected;
    $('banner').hidden = connected || !everConnected;
    $('banner').textContent = 'Connexion perdue, reconnexion…';
  });

  // ---------------------------------------------------------------- Adresses et QR codes

  function urlFor(roomCode) {
    const parts = [];
    if (params.has('demo')) parts.push('demo');
    if (roomCode) parts.push(`salle=${roomCode}`);
    return `${location.origin}${location.pathname}${parts.length ? `?${parts.join('&')}` : ''}`;
  }
  const baseLabel = (location.origin + location.pathname).replace(/^https?:\/\//, '').replace(/\/$/, '');
  let qrFor = null;
  function renderJoinInfo() {
    if (qrFor === code) return;
    qrFor = code;
    const url = urlFor(code);
    $('qr-lobby').innerHTML = qrSvg(url, `${baseLabel}, salle ${code}`);
    $('qr-mini').innerHTML = $('qr-lobby').innerHTML;
    $('qr-challenge').innerHTML = $('qr-lobby').innerHTML;
    $('room-code-challenge').textContent = code;
    $('join-url').textContent = baseLabel;
    $('room-code').textContent = code;
    $('room-code-mini').textContent = code;
  }

  // ---------------------------------------------------------------- Grilles

  const grid = createGrid($('grid'), {
    onSelect(cell) {
      if (solo) { soloSelect(cell); return; }
      if (gameMode(room) === 'challenge') { challengeSelect(cell); return; }
      if (!room?.turn || room.turn.playerUid !== uid || room.turn.placement) return;
      localSelection = cell;
      localSelectionSeq = room.turn.seq;
      render();
      gameStore.select(code, room, cell);
    },
  });
  const answersGrid = createGrid($('answer-grid'), { mode: 'answers' });
  const trapTexts = deck.cards.filter(isTrap).map((card) => card.text);

  /** Grille complète de fin, avec les cartes posées juste pendant la partie. */
  function renderAnswers(results) {
    const board = boardState(results, cardsById);
    const playedCells = new Set(Object.entries(board.cells).filter(([, entry]) => !entry.wrong).map(([cell]) => cell));
    const playedTraps = new Set(board.traps.filter((entry) => !entry.wrong).map((entry) => entry.text));
    answersGrid.setAnswers(answerGrid(deck), trapTexts, playedCells, playedTraps);
  }

  // ---------------------------------------------------------------- Abonnement à la salle

  function watch(roomCode) {
    stopWatching?.();
    if (code !== roomCode) grid.reset();
    code = roomCode;
    roomLoaded = false;
    stopWatching = gameStore.watchRoom(roomCode, (value) => {
      room = value;
      roomLoaded = true;
      if (room?.meta?.hostUid === uid) hostReactions(gameStore, code, room, cardsById, inFlight);
      render();
    });
  }

  // Le navigateur du formateur révèle aussi les cartes dont le chrono est écoulé.
  setInterval(() => {
    if (room?.meta?.hostUid === uid) hostReactions(gameStore, code, room, cardsById, inFlight);
    renderTimer();
    renderChallengeClock();
  }, 250);

  // ---------------------------------------------------------------- Accueil

  $('name-input').value = readStored(NAME_STORAGE_KEY);

  function showHome(error = '') {
    showScreen('home');
    $('room-chip').hidden = true;
    $('me-name').hidden = true;
    const known = Boolean(code);
    $('code-field').hidden = known;
    $('join-room').hidden = !known;
    $('join-room').textContent = known ? `Salle ${code}` : '';
    $('code-input').value = known ? code : $('code-input').value;
    $('join-error').textContent = error;
  }

  $('create-room').addEventListener('click', async () => {
    if (offline) { $('create-error').textContent = OFFLINE_MESSAGE; return; }
    if (busy) return;
    busy = true;
    $('create-room').disabled = true;
    $('create-error').textContent = '';
    try {
      const newCode = await gameStore.createRoom();
      history.replaceState(null, '', urlFor(newCode));
      watch(newCode);
    } catch (error) {
      console.error(error);
      $('create-error').textContent = 'Impossible de créer la partie. Réessayez.';
    } finally {
      busy = false;
      $('create-room').disabled = false;
    }
  });

  $('code-input').addEventListener('input', () => {
    $('code-input').value = normalizeCode($('code-input').value);
  });

  $('join-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (offline) { $('join-error').textContent = OFFLINE_MESSAGE; return; }
    if (busy) return;
    const joinCode = code ?? normalizeCode($('code-input').value);
    const name = $('name-input').value;
    busy = true;
    $('join-submit').disabled = true;
    $('join-error').textContent = '';
    try {
      const error = await gameStore.join(joinCode, name);
      if (error) {
        $('join-error').textContent = error;
        if (error.startsWith('Aucune partie') && code) {
          code = null;
          history.replaceState(null, '', urlFor(null));
          showHome(error);
        }
        return;
      }
      store(NAME_STORAGE_KEY, name.trim());
      if (joinCode !== code || !stopWatching) {
        history.replaceState(null, '', urlFor(joinCode));
        watch(joinCode);
      } else {
        render();
      }
    } finally {
      busy = false;
      $('join-submit').disabled = false;
    }
  });

  // ---------------------------------------------------------------- Rendu principal

  function role() {
    if (!room?.meta) return 'none';
    if (room.meta.hostUid === uid) return 'host';
    const me = room.players?.[uid];
    if (me?.removed) return 'removed';
    if (me?.name) return 'player';
    return 'visitor';
  }

  function nameOf(playerUid) {
    return room?.players?.[playerUid]?.name ?? 'Un participant';
  }

  function render() {
    document.body.dataset.mode = solo ? 'solo' : 'room';
    if (solo) { renderSolo(); return; }
    if (!code) { showHome(); return; }
    if (!roomLoaded) return;
    const who = role();
    if (who === 'none') {
      code = null;
      history.replaceState(null, '', urlFor(null));
      showHome('Aucune partie avec ce code. Elle a peut-être été supprimée.');
      return;
    }
    $('room-chip').hidden = false;
    $('room-chip').textContent = `Salle ${code}`;
    $('me-name').hidden = who !== 'player';
    $('me-name').textContent = who === 'player' ? nameOf(uid) : '';
    document.body.dataset.role = who;

    if (who === 'removed') {
      gameStore.closePresence();
      showMessage('Vous avez été retiré de la partie', 'Le formateur vous a retiré de cette partie.');
      return;
    }
    if (who === 'visitor') {
      if (room.meta.status === 'finished') {
        showMessage('Cette partie est terminée', 'Demandez au formateur le code d\'une nouvelle partie.');
        return;
      }
      showHome($('join-error').textContent);
      return;
    }
    if (who === 'player') gameStore.openPresence(code);

    const status = room.meta.status;
    if (status === 'lobby') {
      if (who === 'host') renderHostLobby(); else renderPlayerLobby();
    } else if (status === 'playing') {
      if (gameMode(room) === 'challenge') {
        if (who === 'host') renderChallengeHost(); else renderChallengePlayer();
      } else {
        renderGame(who === 'host');
      }
    } else if (gameMode(room) === 'challenge') {
      renderChallengeEnd(who === 'host');
    } else {
      renderEnd(who === 'host');
    }
  }

  // ---------------------------------------------------------------- Salle d'attente

  function playerItem(playerUid, player, { removable = false, progress = null, active = false } = {}) {
    const item = document.createElement('li');
    item.className = 'player';
    item.classList.toggle('is-offline', !isConnected(player));
    item.classList.toggle('is-active', active);
    const dot = document.createElement('span');
    dot.className = 'presence-dot';
    dot.title = isConnected(player) ? 'Connecté' : 'Déconnecté';
    item.append(dot, text('span', player.name, 'player-name'));
    if (!isConnected(player)) item.append(text('span', 'déconnecté', 'player-status'));
    if (playerUid === uid) item.append(text('span', '(vous)', 'player-you'));
    if (progress) item.append(text('span', progress, 'player-progress'));
    if (removable) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'icon-button';
      button.setAttribute('aria-label', `Retirer ${player.name}`);
      button.title = `Retirer ${player.name}`;
      button.textContent = '×';
      button.addEventListener('click', async () => {
        const ok = await confirmAction(`Retirer ${player.name} ?`,
          'Ses cartes restantes ne seront pas jouées ; ses résultats déjà obtenus restent comptés.', 'Retirer');
        if (!ok) return;
        await gameStore.removePlayer(code, playerUid);
        if (room?.turn?.playerUid === playerUid && !room.turn.revealed && room.meta.status === 'playing') {
          await gameStore.nextTurn(code, room, { skip: true });
        }
      });
      item.append(button);
    }
    return item;
  }

  function sortedPlayers() {
    return activePlayers(room).sort(([, a], [, b]) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0));
  }

  function renderHostLobby() {
    showScreen('host-lobby');
    renderJoinInfo();
    const players = sortedPlayers();
    $('lobby-count').textContent = `${players.length} / ${MAX_PLAYERS}`;
    $('lobby-players').replaceChildren(...players.map(([id, p]) => playerItem(id, p, { removable: true })));
    $('lobby-empty').hidden = players.length > 0;

    const mode = gameMode(room);
    const modeOptions = $('mode-options');
    if (!modeOptions.childElementCount) {
      for (const id of GAME_MODES) {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'radio');
        button.className = 'segment';
        button.dataset.mode = id;
        button.textContent = GAME_MODE_LABELS[id];
        button.addEventListener('click', () => gameStore.setMode(code, id));
        modeOptions.append(button);
      }
    }
    for (const button of modeOptions.children) button.setAttribute('aria-checked', String(button.dataset.mode === mode));
    $('mode-hint').textContent = mode === 'challenge'
      ? 'Tout le monde répond aux mêmes cartes, chacun à son rythme. Résultats et podium à la fin ; à score égal, le plus rapide l\'emporte.'
      : 'Chacun pioche une carte à son tour, correction et débrief en équipe après chaque carte.';
    $('timer-setting').hidden = mode === 'challenge';
    $('full-deck-option').hidden = mode === 'challenge';
    $('full-deck-hint').hidden = mode === 'challenge';
    if (mode === 'challenge') {
      const bounds = challengeBounds(stats);
      const count = effectiveChallengeCount(room, stats);
      const input = $('cards-value');
      $('cards-label').textContent = 'Cartes (les mêmes pour tous)';
      $('cards-hint').textContent = `De ${bounds.min} à ${bounds.max}`;
      input.disabled = false;
      input.min = String(bounds.min);
      input.max = String(bounds.max);
      if (document.activeElement !== input) input.value = String(count);
      $('cards-minus').disabled = count <= bounds.min;
      $('cards-plus').disabled = count >= bounds.max;
      $('launch').disabled = !players.length;
      return;
    }
    $('cards-label').textContent = 'Cartes par personne';
    $('cards-value').min = '1';

    const max = maxCardsPerPlayer(stats, players.length);
    const value = effectiveCardsPerPlayer(room, stats);
    const full = readStored(fullDeckKey(code)) === '1';
    const plan = fullDeckPlan(stats, players.length);
    const input = $('cards-value');
    input.max = String(Math.max(max, 1));
    input.disabled = !players.length || full;
    if (document.activeElement !== input) input.value = !players.length ? '' : String(full && plan ? plan.perPlayer : value);
    $('cards-hint').textContent = full ? '' : players.length ? `Maximum ${max}` : `${cardIds.length} cartes dans le paquet`;
    $('cards-minus').disabled = !players.length || full || value <= 1;
    $('cards-plus').disabled = !players.length || full || value >= max;
    $('full-deck').checked = full;
    $('full-deck-hint').textContent = !full ? '' : !players.length ? 'En attente des participants'
      : plan ? `${plan.grid} notions + ${plan.traps} piège${plan.traps > 1 ? 's' : ''} : ${plan.perPlayer} cartes chacun`
        : 'Pas assez de pièges pour ce nombre de participants';

    const timer = room.meta.timerSeconds ?? 0;
    const options = $('timer-options');
    if (!options.childElementCount) {
      for (const seconds of TIMER_CHOICES) {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('role', 'radio');
        button.className = 'segment';
        button.dataset.seconds = String(seconds);
        button.textContent = seconds ? `${seconds} s` : 'Sans';
        button.addEventListener('click', () => gameStore.setTimer(code, seconds));
        options.append(button);
      }
    }
    for (const button of options.children) button.setAttribute('aria-checked', String(Number(button.dataset.seconds) === timer));
    $('launch').disabled = !players.length || (full && !plan);
  }

  $('full-deck').addEventListener('change', () => {
    store(fullDeckKey(code), $('full-deck').checked ? '1' : '0');
    if (room?.meta?.status === 'lobby') renderHostLobby();
  });

  function changeCards(delta) {
    if (gameMode(room) === 'challenge') {
      const bounds = challengeBounds(stats);
      gameStore.setChallengeCount(code, Math.min(Math.max(effectiveChallengeCount(room, stats) + delta, bounds.min), bounds.max));
      return;
    }
    const players = activePlayers(room).length;
    const max = maxCardsPerPlayer(stats, players);
    const next = clampCardsPerPlayer(effectiveCardsPerPlayer(room, stats) + delta, max);
    gameStore.setCardsPerPlayer(code, next);
  }
  $('cards-minus').addEventListener('click', () => changeCards(-1));
  $('cards-plus').addEventListener('click', () => changeCards(1));

  /** Saisie au clavier : appliquée à la validation (Entrée) ou en quittant le champ, ramenée dans [1, maximum]. */
  function commitCardsInput() {
    if (!room?.meta) return;
    const input = $('cards-value');
    if (gameMode(room) === 'challenge') {
      const bounds = challengeBounds(stats);
      const current = effectiveChallengeCount(room, stats);
      const raw = Math.floor(Number(input.value));
      const next = input.value.trim() === '' || !Number.isFinite(raw) ? current : Math.min(Math.max(raw, bounds.min), bounds.max);
      input.value = String(next);
      if (next !== current || room.meta.challengeCount !== next) gameStore.setChallengeCount(code, next);
      return;
    }
    const max = maxCardsPerPlayer(stats, activePlayers(room).length);
    if (!max) return;
    const next = clampCardsPerPlayer(input.value.trim() === '' ? effectiveCardsPerPlayer(room, stats) : input.value, max);
    input.value = String(next);
    if (next !== effectiveCardsPerPlayer(room, stats) || room.meta.cardsPerPlayer !== next) gameStore.setCardsPerPlayer(code, next);
  }
  $('cards-value').addEventListener('change', commitCardsInput);
  $('cards-value').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); commitCardsInput(); }
  });

  $('launch').addEventListener('click', async () => {
    if (busy || !room) return;
    busy = true;
    $('launch').disabled = true;
    try {
      await gameStore.launch(code, room, cards, { fullDeck: readStored(fullDeckKey(code)) === '1' });
    } finally { busy = false; }
  });

  async function deleteRoom() {
    const ok = await confirmAction('Supprimer la salle ?', 'La partie et tous ses résultats seront effacés pour tout le monde.', 'Supprimer');
    if (!ok) return;
    stopWatching?.();
    stopWatching = null;
    await gameStore.deleteRoom(code);
    code = null;
    room = null;
    qrFor = null;
    history.replaceState(null, '', urlFor(null));
    showHome();
  }
  $('delete-room-lobby').addEventListener('click', deleteRoom);
  $('delete-room-end').addEventListener('click', deleteRoom);

  function renderPlayerLobby() {
    showScreen('player-lobby');
    $('player-welcome').textContent = `Bienvenue ${nameOf(uid)} !`;
    $('player-waiting').textContent = gameMode(room) === 'challenge'
      ? `Mode défi : ${effectiveChallengeCount(room, stats)} cartes, les mêmes pour tout le monde, à votre rythme. Les résultats s'affichent quand tout le monde a terminé ; à score égal, le plus rapide l'emporte. En attente du lancement…`
      : 'En attente du lancement de la partie par le formateur…';
    $('player-lobby-list').replaceChildren(...sortedPlayers().map(([id, p]) => playerItem(id, p)));
  }

  // ---------------------------------------------------------------- Partie

  function plannedTotal() {
    const played = playedCounts(room.results);
    let total = resultList(room.results).length;
    for (const [id, player] of activePlayers(room)) total += Math.max(0, (player.quota ?? 0) - (played[id] ?? 0));
    return total;
  }

  function renderGame(isHost) {
    showScreen('game');
    $('card-panel').hidden = false;
    $('grid').hidden = false;
    $('validate').textContent = 'Valider';
    document.body.classList.toggle('is-host', isHost);
    const turn = room.turn ?? {};
    const results = room.results ?? {};
    const card = turn.cardId ? cardsById[turn.cardId] : null;
    const result = turn.revealed ? results[turn.seq] : null;
    const isMine = turn.playerUid === uid && !turn.done;
    const me = room.players?.[uid];
    const spectator = !isHost && me && me.quota === 0;
    const played = resultList(results).length;
    const total = plannedTotal();

    if (localSelectionSeq !== turn.seq || turn.placement) { localSelection = null; localSelectionSeq = null; }

    // Bandeau du tour
    if (turn.done) $('turn-who').textContent = 'Toutes les cartes ont été jouées';
    else if (turn.revealed) $('turn-who').textContent = isMine ? 'Votre carte : correction' : `Carte de ${nameOf(turn.playerUid)} : correction`;
    else if (isMine) $('turn-who').textContent = 'À vous de jouer !';
    else $('turn-who').textContent = `À ${nameOf(turn.playerUid)} de jouer`;
    $('turn-bar').classList.toggle('is-mine', isMine && !turn.revealed);

    // Carte
    const current = Math.min(total, played + (card && !turn.revealed ? 1 : 0)) || (total ? 1 : 0);
    $('card-meta').textContent = turn.done ? `${played} cartes jouées` : `Carte ${Math.max(current, 1)} sur ${total}`;
    renderFlipCard(turn, card, isMine);
    const choosing = isMine && card && !turn.placement && !turn.revealed;
    const selection = choosing ? (localSelection ?? turn.selection ?? null) : (turn.placement ?? turn.selection ?? null);
    $('validate').hidden = !choosing;
    $('validate').disabled = !selection;
    let hint = '';
    if (choosing) hint = selection ? `Votre choix : ${choiceLabel(selection)}. Validez quand vous êtes sûr.` : 'Glissez la carte dans la colonne du bon événement, ou sur la zone Piège. Vous pouvez aussi toucher une case puis valider.';
    else if (card && !turn.revealed && turn.placement) hint = 'Correction en cours…';
    else if (card && !turn.revealed && selection) hint = `Hésite sur : ${choiceLabel(selection)}`;
    else if (turn.done) hint = 'Partie terminée : place aux résultats.';
    else if (spectator) hint = 'Plus assez de cartes pour vous faire jouer : vous suivez la partie en spectateur.';
    $('card-hint').textContent = hint;

    grid.setInteractive(Boolean(choosing));
    const expected = result && card ? expectedCells(card, result.cell ?? null, occupiedBefore(results, cardsById, turn.seq)) : [];
    grid.update(result && card ? { chosen: result.cell ?? null, correct: expected } : { selection });
    grid.setFilled(boardState(results, cardsById));

    // Correction
    renderCorrection(card, result, expected);
    if (result && card) {
      if (lastRevealedSeq !== turn.seq) {
        if (lastRevealedSeq !== null && turn.playerUid === uid) navigator.vibrate?.(150); // pas au chargement
        lastRevealedSeq = turn.seq;
      }
    }

    // Formateur
    $('solo-controls').hidden = true;
    $('host-controls').hidden = !isHost;
    if (isHost) {
      renderJoinInfo();
      const hasNext = Boolean(nextPlayer({ order: room.meta.playerOrder, players: room.players, results, currentUid: turn.playerUid ?? null }));
      $('next-card').hidden = !(turn.revealed || turn.done);
      $('next-card').textContent = hasNext && !turn.done ? 'Carte suivante' : 'Voir les résultats';
      $('skip-turn').hidden = Boolean(turn.revealed || turn.done);
      $('skip-turn').textContent = card ? 'Passer son tour (il retrouvera cette carte)' : 'Passer son tour';
      const team = teamScore(results);
      $('score-line').textContent = team.count
        ? `Équipe : ${formatPercent(team.percent)} · ${scoreWords(team)}`
        : 'Équipe : aucune carte jouée';
      const counts = playedCounts(results);
      const order = asList(room.meta.playerOrder);
      const players = sortedPlayers().sort(([a], [b]) => {
        const ia = order.indexOf(a); const ib = order.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      $('game-players').replaceChildren(...players.map(([id, p]) => playerItem(id, p, {
        removable: true,
        active: id === turn.playerUid && !turn.done,
        progress: p.quota === 0 ? 'spectateur' : p.quota == null ? 'arrive…' : `${counts[id] ?? 0} / ${p.quota}`,
      })));
    }

    // Participant
    $('my-progress').hidden = isHost || spectator;
    if (!isHost && !spectator) {
      const mine = playerScores(results)[uid];
      const done = mine?.count ?? 0;
      $('my-progress-text').textContent = `Vos cartes : ${done} / ${me?.quota ?? '–'}${mine ? ` · ${formatPercent(mine.percent)} de bonnes réponses` : ''}`;
      const team = teamScore(results);
      $('team-progress-text').textContent = team.count ? `Équipe : ${formatPercent(team.percent)}` : '';
    }
    renderTimer();
  }

  /** Correction d'une carte (verdict, cases, explications), commune à la partie en groupe et à l'entraînement. */
  function renderCorrection(card, result, expected = []) {
    $('correction').hidden = !(result && card);
    if (!result || !card) return;
    const verdictNode = $('verdict');
    verdictNode.textContent = result.timedOut ? `${VERDICT_LABELS[result.verdict]} · Temps écoulé` : VERDICT_LABELS[result.verdict];
    verdictNode.className = `verdict verdict-${result.verdict}`;
    $('chosen-region').textContent = !result.cell ? 'Aucun (temps écoulé)' : result.verdict === 'right' ? cellLabel(result.cell) : choiceLabel(result.cell);
    $('correct-label').textContent = expected.length > 1 ? 'Bonnes réponses' : 'Bonne réponse';
    $('correct-region').textContent = answersLabel(card, expected);
    const explanation = explanationFor(card, result.cell ?? null, expected[0] ?? null);
    $('explanation-targeted').hidden = !explanation.targeted;
    setTypo($('explanation-targeted'), explanation.targeted ?? '');
    setTypo($('explanation'), explanation.general);
    $('reference').textContent = `Scrum Guide 2020 · ${explanation.reference}`;
  }

  /**
   * Carte face cachée, retournée quand le joueur actif la touche. L'animation n'est jouée que si cet écran
   * a vu la carte face cachée : au chargement d'une carte déjà retournée, elle s'affiche directement.
   */
  let shownCardKey;          // undefined : premier rendu ; null : face cachée ; sinon tour et carte affichés
  function renderFlipCard(turn, card, isMine) {
    showFlipCard({
      key: card ? `${turn.seq}:${turn.cardId}` : null, card, hidden: Boolean(turn.done),
      canFlip: isMine && !card && !turn.done, waitingText: `${nameOf(turn.playerUid)} va retourner la carte`,
      canDrag: Boolean(isMine && card && !turn.placement && !turn.revealed),
    });
  }

  function showFlipCard({ key, card, hidden, canFlip, waitingText, canDrag = false }) {
    const flip = $('flip-card');
    flip.closest('.card-stage').hidden = hidden;
    if (key !== shownCardKey) {
      const animate = shownCardKey === null && key !== null;
      flip.classList.toggle('no-anim', !animate);
      if (card) setTypo($('card-text'), card.text);
      flip.classList.toggle('is-flipped', Boolean(card));
      shownCardKey = key;
      if (!animate) requestAnimationFrame(() => requestAnimationFrame(() => flip.classList.remove('no-anim')));
    }
    flip.disabled = !canFlip && !canDrag;
    flip.classList.toggle('is-draggable', canDrag);
    draggable = canDrag;
    if (canFlip) flip.setAttribute('aria-label', 'Retourner la carte');
    else flip.removeAttribute('aria-label');
    $('back-hint').textContent = canFlip ? 'Touchez la carte pour la retourner' : waitingText;
    $('flip-back').setAttribute('aria-hidden', String(Boolean(card)));
    $('flip-front').setAttribute('aria-hidden', String(!card));
  }

  function renderTimer() {
    const node = $('timer');
    const turn = room?.turn;
    const timer = room?.meta?.timerSeconds ?? 0;
    if (gameMode(room) === 'challenge' && !solo) return;   // chrono du défi : voir renderChallengeClock
    node.classList.remove('is-elapsed');
    if (!room || room.meta?.status !== 'playing' || !turn?.cardId || turn.revealed || turn.placement || !timer) {
      node.hidden = true;
      return;
    }
    const left = secondsLeft(turn.drawnAt, timer, gameStore.serverNow());
    if (left === null) { node.hidden = true; return; }
    node.hidden = false;
    node.textContent = formatSeconds(left);
    node.classList.toggle('is-urgent', left <= 5);
    node.setAttribute('aria-label', `${left} secondes restantes`);
  }

  // ---------------------------------------------------------------- Glisser-déposer
  // La carte retournée se glisse sur une case (souris, stylet ou doigt) : le survol sélectionne la case, visible
  // de tous comme un toucher, et le dépôt valide le placement. Toucher une case puis « Valider » reste possible.

  let draggable = false;
  let drag = null;   // { id, startX, startY, ghost, cell }
  const DRAG_THRESHOLD = 6;

  function chooseCell(cell) {
    if (solo) { soloSelect(cell); return; }
    if (gameMode(room) === 'challenge') { challengeSelect(cell); return; }
    if (!room?.turn || room.turn.playerUid !== uid || room.turn.placement) return;
    localSelection = cell;
    localSelectionSeq = room.turn.seq;
    render();
    gameStore.select(code, room, cell);
  }

  async function dropOn(cell) {
    chooseCell(cell);
    if (solo) { soloValidate(); return; }
    if (gameMode(room) === 'challenge') { challengeValidate(); return; }
    if (!room) return;
    $('validate').disabled = true;
    const ok = await gameStore.place(code, room, cell);
    if (!ok) $('card-hint').textContent = 'Placement refusé : le temps est peut-être écoulé.';
  }

  // Le geste est suivi sur toute la fenêtre (pas par capture du pointeur sur la carte, que le navigateur peut
  // perdre quand la carte est redessinée) : le relâcher est toujours reçu, le placement validé et le curseur rétabli.
  function onDragMove(event) {
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.ghost) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      const ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      ghost.textContent = $('card-text').textContent;
      document.body.append(ghost);
      document.body.classList.add('is-dragging');
      drag.ghost = ghost;
    }
    event.preventDefault();
    drag.ghost.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
    const cell = grid.cellAt(event.clientX, event.clientY);
    if (cell !== drag.cell) {
      drag.cell = cell;
      grid.setDropTarget(cell);
      if (cell) chooseCell(cell);
    }
  }

  function onDragEnd(event) {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.id)) return;
    // Ce qui est en surbrillance au moment du lâcher est retenu : la colonne sous le pointeur, à défaut la dernière
    // colonne survolée (le navigateur peut terminer le geste par une annulation, ou sans position exploitable).
    const dragged = Boolean(drag.ghost);
    const under = event.type === 'pointerup' && Number.isFinite(event.clientX) ? grid.cellAt(event.clientX, event.clientY) : null;
    const cell = dragged ? under ?? drag.cell : null;
    endDrag();
    if (cell && draggable) dropOn(cell);
  }

  function endDrag() {
    drag?.ghost?.remove();
    grid.setDropTarget(null);
    document.body.classList.remove('is-dragging');
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragEnd);
    window.removeEventListener('mouseup', onDragEnd);
    window.removeEventListener('touchend', onDragEnd);
    drag = null;
  }

  $('flip-card').addEventListener('pointerdown', (event) => {
    if (!draggable || event.button > 0) return;
    endDrag();
    drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, ghost: null, cell: null };
    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragEnd);
    window.addEventListener('mouseup', onDragEnd);
    window.addEventListener('touchend', onDragEnd);
  });
  window.addEventListener('blur', endDrag);
  // Pas de glisser-déposer natif du navigateur sur la carte (il interromprait les événements Pointer).
  $('flip-card').addEventListener('dragstart', (event) => event.preventDefault());

  $('flip-card').addEventListener('click', () => {
    if (solo) { soloFlip(); return; }
    if (room?.turn?.playerUid === uid && !room.turn.cardId) gameStore.draw(code, room);
  });
  $('validate').addEventListener('click', async () => {
    if (solo) { soloValidate(); return; }
    if (gameMode(room) === 'challenge') { challengeValidate(); return; }
    const selection = localSelection ?? room?.turn?.selection;
    if (!room || !selection) return;
    $('validate').disabled = true;
    const ok = await gameStore.place(code, room, selection);
    if (!ok) $('card-hint').textContent = 'Placement refusé : le temps est peut-être écoulé.';
  });

  $('next-card').addEventListener('click', async () => {
    if (busy || !room) return;
    busy = true;
    try {
      const turn = room.turn ?? {};
      const hasNext = !turn.done && nextPlayer({ order: room.meta.playerOrder, players: room.players, results: room.results, currentUid: turn.playerUid ?? null });
      if (hasNext) await gameStore.nextTurn(code, room);
      else await gameStore.finish(code);
    } finally { busy = false; }
  });

  $('skip-turn').addEventListener('click', async () => {
    if (busy || !room) return;
    busy = true;
    try { await gameStore.nextTurn(code, room, { skip: true }); } finally { busy = false; }
  });

  $('end-game').addEventListener('click', async () => {
    const ok = await confirmAction('Terminer la partie ?', 'Les résultats des cartes déjà jouées seront affichés à tout le monde.', 'Terminer');
    if (ok) await gameStore.finish(code);
  });

  // ---------------------------------------------------------------- Fin de partie

  function renderEnd(isHost) {
    showScreen('end');
    document.body.classList.toggle('is-host', isHost);
    const results = room.results ?? {};
    const team = teamScore(results);
    $('team-score').textContent = formatPercent(team.percent);
    $('team-detail').textContent = team.count
      ? `${team.count} carte${team.count > 1 ? 's' : ''} jouée${team.count > 1 ? 's' : ''} · ${scoreWords(team)}`
      : 'Aucune carte jouée.';

    const mine = playerScores(results)[uid];
    $('my-score').hidden = isHost || !mine;
    if (mine) $('my-score').textContent = `Votre score : ${formatPercent(mine.percent)} (${mine.count} carte${mine.count > 1 ? 's' : ''})`;

    const steps = podium(results);
    $('podium-panel').hidden = !steps.length;
    $('podium').replaceChildren(...steps.map((step) => {
      const item = document.createElement('li');
      item.className = `podium-step step-${step.rank}`;
      item.append(text('span', String(step.rank), 'podium-rank'));
      item.append(text('span', step.uids.map(nameOf).join(', '), 'podium-names'));
      item.append(text('span', formatPercent(step.percent), 'podium-percent'));
      return item;
    }));

    renderRecap(results, { withNames: true });
    renderAnswers(results);
    $('ranking-panel').hidden = true;
    $('answers-legend').hidden = false;
    $('recap-title').textContent = 'Les erreurs à revoir';
    $('recap-none').textContent = 'Aucune erreur, bravo à toute l\'équipe !';
    $('end-score-title').textContent = 'Score de l\'équipe';
    $('solo-end-actions').hidden = true;
    $('end-actions').hidden = !isHost;
  }

  /** Récapitulatif des cartes fausses, avec leurs explications. */
  function renderRecap(results, { withNames }) {
    const list = mistakes(results, cardsById);
    $('recap-none').hidden = list.length > 0 || !teamScore(results).count;
    $('recap').replaceChildren(...list.map((mistake) => {
      const item = document.createElement('li');
      item.className = `recap-item verdict-border-${mistake.verdict}`;
      const head = document.createElement('p');
      head.className = 'recap-card';
      setTypo(head, mistake.card.text);
      const meta = document.createElement('p');
      meta.className = 'recap-meta';
      if (withNames) meta.append(text('span', nameOf(mistake.playerUid), 'recap-player'));
      meta.append(
        text('span', mistake.cell ? choiceLabel(mistake.cell) : 'Temps écoulé', `recap-chosen verdict-${mistake.verdict}`),
        text('span', '→', 'recap-arrow'),
        text('span', answersLabel(mistake.card, mistake.expected), 'recap-correct'),
      );
      item.append(head, meta);
      if (mistake.explanation.targeted) {
        const targeted = document.createElement('p');
        targeted.className = 'explanation-targeted';
        setTypo(targeted, mistake.explanation.targeted);
        item.append(targeted);
      }
      const general = document.createElement('p');
      general.className = 'explanation';
      setTypo(general, mistake.explanation.general);
      item.append(general, text('p', `Scrum Guide 2020 · ${mistake.explanation.reference}`, 'reference'));
      return item;
    }));
  }

  $('new-game').addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    try {
      const previous = room?.meta ?? {};
      const newCode = await gameStore.createRoom();
      // La nouvelle partie garde le mode et le nombre de cartes du défi précédent.
      if (previous.mode === 'challenge') {
        await gameStore.setMode(newCode, 'challenge');
        if (previous.challengeCount) await gameStore.setChallengeCount(newCode, previous.challengeCount);
      }
      qrFor = null;
      history.replaceState(null, '', urlFor(newCode));
      watch(newCode);
    } finally { busy = false; }
  });

  // ---------------------------------------------------------------- Défi
  // Les mêmes cartes pour tous, chacun à son rythme ; aucune correction avant la fin.

  let challengeSelection = null;
  let challengeSelectionIndex = null;
  let challengeSending = false;

  function challengeState() {
    const ids = asList(room.meta.challengeCards);
    const mine = challengeAnswers(room.answers, uid);
    const index = Math.min(mine.length, ids.length);
    return { ids, index, finished: ids.length > 0 && index >= ids.length };
  }

  function finishedCount() {
    const playing = activePlayers(room).filter(([, p]) => (p.quota ?? 0) > 0);
    const done = playing.filter(([id, p]) => challengeProgress({ meta: room.meta, player: p, answers: room.answers, uid: id }).finished);
    return { done: done.length, total: playing.length };
  }

  function challengeSelect(cell) {
    if (!room || room.meta.status !== 'playing') return;
    const { index, finished } = challengeState();
    if (finished || challengeSending) return;
    challengeSelection = cell;
    challengeSelectionIndex = index;
    render();
  }

  async function challengeValidate() {
    if (!room || challengeSending) return;
    const { index } = challengeState();
    if (challengeSelectionIndex !== index || !challengeSelection) return;
    challengeSending = true;
    $('validate').disabled = true;
    const ok = await gameStore.answerChallenge(code, room, index, challengeSelection);
    challengeSending = false;
    if (ok) { challengeSelection = null; challengeSelectionIndex = null; window.scrollTo(0, 0); }
    else $('card-hint').textContent = 'Réponse non enregistrée : vérifiez votre connexion et validez à nouveau.';
    render();
  }

  function renderChallengePlayer() {
    showScreen('game');
    document.body.classList.remove('is-host');
    const me = room.players?.[uid];
    const { ids, index, finished } = challengeState();
    if (challengeSelectionIndex !== index) { challengeSelection = null; challengeSelectionIndex = null; }
    const total = ids.length;
    const waiting = me?.quota == null && !finished;   // retardataire pas encore admis

    $('turn-bar').classList.toggle('is-mine', !finished && !waiting);
    $('turn-who').textContent = finished ? 'Défi terminé !' : waiting ? 'Arrivée dans le défi…' : `Défi · carte ${index + 1} sur ${total}`;
    $('card-meta').textContent = finished ? '' : 'Défi : les mêmes cartes pour tout le monde';

    const card = !finished && !waiting ? cardsById[ids[index]] : null;
    showFlipCard({
      key: card ? `challenge:${index}:${card.id}` : null, card, hidden: finished || waiting, canFlip: false, waitingText: '',
      canDrag: Boolean(card) && !challengeSending,
    });
    const choosing = Boolean(card);
    $('card-panel').hidden = !choosing;
    $('grid').hidden = !choosing;
    $('validate').hidden = !choosing;
    $('validate').disabled = !challengeSelection || challengeSending;
    $('validate').textContent = index + 1 >= total ? 'Valider et terminer' : 'Valider';
    let hint = '';
    if (choosing) hint = challengeSelection ? `Votre choix : ${choiceLabel(challengeSelection)}. Validez pour passer à la carte suivante.` : 'Glissez la carte dans la colonne du bon événement, ou sur la zone Piège ; ou touchez une case puis validez. Pas de retour en arrière.';
    $('card-hint').textContent = hint;

    // Pas de correction pendant le défi : la grille reste vide, seule la sélection en cours est montrée.
    grid.setInteractive(choosing);
    grid.update({ selection: choosing ? challengeSelection : null });
    grid.setFilled({ cells: {}, traps: [] });
    $('correction').hidden = true;
    $('host-controls').hidden = true;
    $('solo-controls').hidden = true;

    $('my-progress').hidden = false;
    const { done, total: players } = finishedCount();
    if (finished) {
      const progress = challengeProgress({ meta: room.meta, player: me, answers: room.answers, uid });
      $('my-progress-text').replaceChildren(Object.assign(document.createElement('span'), { className: 'challenge-done' }));
      const box = $('my-progress-text').firstChild;
      box.append(text('span', 'Votre temps'), text('strong', formatDuration(progress.elapsed, { tenths: true })),
        text('span', 'Les résultats et le podium s\'afficheront quand tout le monde aura terminé.'));
      $('team-progress-text').textContent = `${done} / ${players} participant${players > 1 ? 's ont' : ' a'} terminé`;
    } else {
      $('my-progress-text').textContent = `Vos réponses : ${index} / ${total}`;
      $('team-progress-text').textContent = done ? `${done} / ${players} participant${players > 1 ? 's ont' : ' a'} déjà terminé` : '';
    }
    renderChallengeClock();
  }

  function renderChallengeHost() {
    showScreen('challenge-host');
    document.body.classList.add('is-host');
    renderJoinInfo();
    const total = asList(room.meta.challengeCards).length;
    const { done, total: players } = finishedCount();
    $('challenge-count').textContent = `${done} / ${players} terminé${done > 1 ? 's' : ''}`;
    $('challenge-cards').textContent = `${total} cartes, les mêmes pour tous`;
    const rows = sortedPlayers().map(([id, p]) => {
      const progress = challengeProgress({ meta: room.meta, player: p, answers: room.answers, uid: id });
      const item = playerItem(id, p, { removable: true });
      item.classList.toggle('is-done', progress.finished);
      const bar = document.createElement('span');
      bar.className = 'challenge-bar';
      bar.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('i');
      fill.style.width = `${total ? Math.round((progress.answered / total) * 100) : 0}%`;
      bar.append(fill);
      const label = p.quota == null ? 'arrive…'
        : progress.finished ? `✓ ${formatDuration(progress.elapsed, { tenths: true })}` : `${progress.answered} / ${total}`;
      const status = text('span', label, 'player-progress');
      const remove = item.querySelector('.icon-button');
      item.insertBefore(bar, remove);
      item.insertBefore(status, remove);
      return item;
    });
    $('challenge-players').replaceChildren(...rows);
    renderChallengeClock();
  }

  /** Chrono du défi : depuis le lancement pour le formateur, depuis son départ pour un participant (figé à sa dernière réponse). */
  function renderChallengeClock() {
    if (solo || !room?.meta || room.meta.status !== 'playing' || gameMode(room) !== 'challenge') return;
    const now = gameStore.serverNow();
    if (room.meta.hostUid === uid) {
      const started = room.meta.startedAt;
      $('challenge-clock').textContent = typeof started === 'number' ? formatSeconds(Math.max(0, Math.floor((now - started) / 1000))) : '0:00';
      return;
    }
    const me = room.players?.[uid];
    const node = $('timer');
    const progress = challengeProgress({ meta: room.meta, player: me, answers: room.answers, uid });
    if (!me || me.quota == null || typeof room.meta.startedAt !== 'number') { node.hidden = true; return; }
    const elapsed = progress.finished ? progress.elapsed ?? 0 : Math.max(0, now - challengeStart(room.meta, me));
    node.hidden = false;
    node.classList.remove('is-urgent');
    node.classList.add('is-elapsed');
    node.textContent = formatSeconds(Math.floor(elapsed / 1000));
    node.setAttribute('aria-label', `Temps écoulé : ${formatDuration(elapsed)}`);
  }

  $('end-challenge').addEventListener('click', async () => {
    const ok = await confirmAction('Terminer le défi maintenant ?', 'Les cartes sans réponse compteront comme fausses, et les résultats seront affichés à tout le monde.', 'Terminer');
    if (ok) await gameStore.finish(code);
  });

  function renderChallengeEnd(isHost) {
    showScreen('end');
    document.body.classList.toggle('is-host', isHost);
    const ranking = challengeRanking({ meta: room.meta, players: room.players, answers: room.answers, cardsById });
    const team = challengeTeamScore(ranking);
    $('end-score-title').textContent = 'Score de l\'équipe';
    $('team-score').textContent = formatPercent(team.percent);
    const total = asList(room.meta.challengeCards).length;
    $('team-detail').textContent = ranking.length
      ? `Défi de ${total} cartes · ${ranking.length} participant${ranking.length > 1 ? 's' : ''} · ${scoreWords(team)}`
      : 'Aucune réponse.';

    const mine = ranking.find((row) => row.uid === uid);
    $('my-score').hidden = isHost || !mine;
    if (mine) {
      $('my-score').textContent = `Votre score : ${formatPercent(mine.percent)} · ${mine.finished ? formatDuration(mine.elapsed, { tenths: true }) : `${mine.answered} / ${mine.total} répondues`} · ${mine.rank}${mine.rank === 1 ? 'er' : 'e'} sur ${ranking.length}`;
    }

    const steps = challengePodium(ranking);
    $('podium-panel').hidden = !steps.length;
    $('podium').replaceChildren(...steps.map((step) => {
      const item = document.createElement('li');
      item.className = `podium-step step-${step.rank}`;
      item.append(text('span', String(step.rank), 'podium-rank'));
      item.append(text('span', step.rows.map((row) => nameOf(row.uid)).join(', '), 'podium-names'));
      item.append(text('span', formatPercent(step.rows[0].percent), 'podium-percent'));
      const row = step.rows[0];
      item.append(text('span', row.finished ? formatDuration(row.elapsed, { tenths: true }) : `${row.answered} / ${row.total} répondues`, 'podium-time'));
      return item;
    }));

    $('ranking-panel').hidden = ranking.length < 2;
    $('ranking').replaceChildren(...ranking.map((row) => {
      const item = document.createElement('li');
      item.classList.toggle('is-me', row.uid === uid);
      const name = text('span', nameOf(row.uid), 'rk-name');
      name.append(text('span', scoreWords(row), 'rk-detail'));
      item.append(
        text('span', `${row.rank}`, 'rk-rank'),
        name,
        text('span', formatPercent(row.percent), 'rk-score'),
        text('span', row.finished ? formatDuration(row.elapsed, { tenths: true }) : `non terminé (${row.answered} / ${row.total})`, 'rk-time'),
      );
      return item;
    }));

    if (isHost) {
      $('recap-title').textContent = 'Les cartes à revoir ensemble';
      renderChallengeRecap();
      renderAnswers({});
      $('answers-legend').hidden = true;
    } else {
      const myResults = challengeResults({ cardIds: room.meta.challengeCards, answers: room.answers, cardsById, onlyUid: uid });
      $('recap-title').textContent = 'Vos erreurs à revoir';
      renderRecap(myResults, { withNames: false });
      $('recap-none').textContent = mine ? 'Aucune erreur, bravo !' : '';
      $('recap-none').hidden = !mine || mistakes(myResults, cardsById).length > 0;
      renderAnswers(myResults);
      $('answers-legend').hidden = false;
    }
    $('breakdown-panel').hidden = true;
    $('solo-end-actions').hidden = true;
    $('end-actions').hidden = !isHost;
  }

  /** Écran du formateur : les cartes ratées par au moins un participant, les moins réussies d'abord, pour le débrief. */
  function renderChallengeRecap() {
    const stats = challengeCardStats({ meta: room.meta, answers: room.answers, cardsById }).filter((stat) => stat.answered && stat.right < stat.answered);
    $('recap-none').textContent = 'Toutes les cartes ont été réussies par tout le monde, bravo à toute l\'équipe !';
    $('recap-none').hidden = stats.length > 0;
    $('recap').replaceChildren(...stats.map((stat) => {
      const item = document.createElement('li');
      item.className = 'recap-item verdict-border-wrong';
      const head = document.createElement('p');
      head.className = 'recap-card';
      setTypo(head, stat.card.text);
      const meta = document.createElement('p');
      meta.className = 'recap-meta';
      meta.append(text('span', `${stat.right} / ${stat.answered} juste${stat.right > 1 ? 's' : ''}`, 'recap-stat'), text('span', '→', 'recap-arrow'),
        text('span', answersLabel(stat.card), 'recap-correct'));
      const choiceName = (key) => (key === TRAP ? 'Piège' : EVENT_LABELS[key] ?? 'Autre');
      const wrongChoices = Object.entries(stat.choices).sort((a, b) => b[1] - a[1]).map(([key, n]) => `${choiceName(key)} (${n})`);
      item.append(head, meta);
      if (wrongChoices.length) item.append(text('p', `Réponses fausses : ${wrongChoices.join(', ')}`, 'muted'));
      const general = document.createElement('p');
      general.className = 'explanation';
      setTypo(general, stat.card.explanation);
      item.append(general, text('p', `Scrum Guide 2020 · ${stat.card.reference}`, 'reference'));
      return item;
    }));
  }

  // ---------------------------------------------------------------- Entraînement seul
  // Tout est local : aucune écriture dans la base ni dans le stockage du navigateur.

  let solo = null;   // { ids, index, flipped, selection, results, finished }

  function startSolo(ids) {
    stopWatching?.();
    stopWatching = null;
    code = null;
    room = null;
    roomLoaded = false;
    gameStore.closePresence?.();
    if (location.search.includes('salle=')) history.replaceState(null, '', urlFor(null));
    solo = { ids, index: 0, flipped: false, selection: null, results: {}, finished: false };
    shownCardKey = undefined;
    grid.reset();
    render();
    window.scrollTo(0, 0);
  }

  function soloCard() {
    return cardsById[solo.ids[solo.index]];
  }

  function soloFlip() {
    if (solo.finished || solo.flipped) return;
    solo.flipped = true;
    render();
  }

  function soloSelect(cell) {
    if (!solo.flipped || solo.results[solo.index]) return;
    solo.selection = cell;
    render();
  }

  function soloValidate() {
    if (!solo.flipped || !solo.selection || solo.results[solo.index]) return;
    const card = soloCard();
    const placed = resolvePlacement(solo.selection, card, occupiedBefore(solo.results, cardsById, solo.index));
    solo.results[solo.index] = { playerUid: 'solo', cardId: card.id, cell: placed.cell, verdict: placed.verdict, timedOut: false };
    render();
  }

  function soloNext() {
    if (!solo.results[solo.index]) return;
    if (solo.index + 1 >= solo.ids.length) { solo.finished = true; }
    else { solo.index += 1; solo.flipped = false; solo.selection = null; }
    render();
    window.scrollTo(0, 0);
  }

  function renderSolo() {
    $('room-chip').hidden = true;
    $('me-name').hidden = true;
    document.body.classList.remove('is-host');
    if (solo.finished) { renderSoloEnd(); return; }
    showScreen('game');
    $('card-panel').hidden = false;
    $('grid').hidden = false;
    $('validate').textContent = 'Valider';
    const card = soloCard();
    const result = solo.results[solo.index] ?? null;
    const total = solo.ids.length;
    const last = solo.index + 1 >= total;
    $('turn-who').textContent = `Carte ${solo.index + 1} sur ${total}`;
    $('turn-bar').classList.toggle('is-mine', !result);
    $('timer').hidden = true;
    $('card-meta').textContent = 'Entraînement';
    showFlipCard({
      key: solo.flipped ? `solo:${solo.index}:${card.id}` : null, card: solo.flipped ? card : null,
      hidden: false, canFlip: !solo.flipped, waitingText: '', canDrag: Boolean(solo.flipped && !result),
    });
    const choosing = solo.flipped && !result;
    $('validate').hidden = !choosing;
    $('validate').disabled = !solo.selection;
    $('card-hint').textContent = choosing
      ? (solo.selection ? `Votre choix : ${choiceLabel(solo.selection)}. Validez quand vous êtes sûr.` : 'Glissez la carte dans la colonne du bon événement, ou sur la zone Piège. Vous pouvez aussi toucher une case puis valider.')
      : '';
    grid.setInteractive(Boolean(choosing));
    const expected = result ? expectedCells(card, result.cell, occupiedBefore(solo.results, cardsById, solo.index)) : [];
    grid.update(result ? { chosen: result.cell, correct: expected } : { selection: solo.selection });
    grid.setFilled(boardState(solo.results, cardsById));
    renderCorrection(card, result, expected);
    $('host-controls').hidden = true;
    $('my-progress').hidden = true;
    $('solo-controls').hidden = false;
    $('solo-next').hidden = !result;
    $('solo-next').textContent = last ? 'Voir les résultats' : 'Carte suivante';
    const score = teamScore(solo.results);
    $('solo-score').textContent = score.count
      ? `Score : ${formatPercent(score.percent)} · ${scoreWords(score)}`
      : 'Score : aucune carte jouée';
  }

  /** Fin d'entraînement : score par groupe, et le groupe à revoir en priorité. */
  function renderBreakdown(results) {
    const groups = breakdown(results, cardsById);
    $('breakdown-panel').hidden = groups.length === 0;
    $('breakdown').replaceChildren(...groups.map((group) => {
      const li = document.createElement('li');
      const pct = group.percent ?? 0;
      li.className = pct >= 75 ? 'is-good' : 'is-weak';
      li.innerHTML = `<span class="bd-label"></span><span class="bd-bar" aria-hidden="true"><i style="width:${pct}%"></i></span><span class="bd-value"></span>`;
      li.querySelector('.bd-label').textContent = group.label;
      li.querySelector('.bd-value').textContent = `${formatPercent(group.percent)} · ${group.count} carte${group.count > 1 ? 's' : ''}`;
      return li;
    }));
    const weak = weakestGroup(groups);
    $('breakdown-tip').textContent = weak
      ? (weak.id === 'trap'
        ? 'À revoir en priorité : les cartes pièges, qui ne figurent pas dans le Scrum Guide. Rejouez vos erreurs.'
        : `À revoir en priorité : ${weak.label}. Rejouez vos erreurs, ou relisez ce que le Scrum Guide dit de cet événement.`)
      : groups.length ? 'Aucun point faible : tout est au-dessus de 75 %.' : '';
  }

  function renderSoloEnd() {
    showScreen('end');
    const score = teamScore(solo.results);
    $('end-score-title').textContent = 'Votre score';
    $('team-score').textContent = formatPercent(score.percent);
    $('team-detail').textContent = score.count
      ? `${score.count} carte${score.count > 1 ? 's' : ''} jouée${score.count > 1 ? 's' : ''} · ${scoreWords(score)}`
      : 'Aucune carte jouée.';
    $('my-score').hidden = true;
    $('podium-panel').hidden = true;
    renderRecap(solo.results, { withNames: false });
    renderBreakdown(solo.results);
    renderAnswers(solo.results);
    $('ranking-panel').hidden = true;
    $('answers-legend').hidden = false;
    $('recap-title').textContent = 'Les erreurs à revoir';
    $('recap-none').textContent = 'Aucune erreur, bravo !';
    $('end-actions').hidden = true;
    $('solo-end-actions').hidden = false;
    $('replay-mistakes').hidden = !mistakes(solo.results, cardsById).length;
  }

  /** Cartes d'un entraînement : le nombre saisi, ou tout le paquet (toutes les notions et 1 piège). */
  function trainingIds() {
    if ($('training-full').checked) return dealFullDeck(cards, ['solo']).solo;
    const ids = drawTrainingDeck(cards, $('training-count').value);
    $('training-count').value = String(ids.length);
    return ids;
  }
  const soloPlan = fullDeckPlan(stats, 1);
  $('training-full-hint').textContent = soloPlan ? `(${soloPlan.grid} notions + ${soloPlan.traps} piège)` : '';
  $('training-full').addEventListener('change', () => { $('training-count').disabled = $('training-full').checked; });
  $('training-form').addEventListener('submit', (event) => {
    event.preventDefault();
    startSolo(trainingIds());
  });
  $('solo-next').addEventListener('click', soloNext);
  $('solo-stop').addEventListener('click', async () => {
    if (!solo) return;
    const ok = await confirmAction('Arrêter l\'entraînement ?', 'Vous verrez les résultats des cartes déjà jouées.', 'Arrêter');
    if (!ok) return;
    solo.finished = true;
    render();
  });
  $('replay-mistakes').addEventListener('click', () => {
    const ids = mistakes(solo.results, cardsById).map((mistake) => mistake.cardId);
    // Même règle qu'au tirage : pas de piège en premier, ni deux de suite.
    if (ids.length) startSolo(orderWithTraps(ids.filter((id) => !(isTrap(cardsById[id]))), ids.filter((id) => isTrap(cardsById[id]))));
  });
  $('new-training').addEventListener('click', () => {
    startSolo(trainingIds());
  });
  $('training-home').addEventListener('click', () => {
    solo = null;
    shownCardKey = undefined;
    render();
    window.scrollTo(0, 0);
  });

  // ---------------------------------------------------------------- Démarrage

  if (code && offline) {
    code = null;
    showHome(OFFLINE_MESSAGE);
  } else if (code) {
    showScreen('status');
    $('status-text').textContent = 'Ouverture de la salle…';
    watch(code);
  } else {
    showHome();
  }
}
