import { createDiagnostics } from "./diagnostics/buffer.mjs";
import { createCompetition } from "./competition/controller.mjs";
import { chromium } from "playwright";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { HaxballStatsTracker } from "./stats/index.mjs";
import { createGoalAttributionEngine } from "./stats/goal-attribution.mjs";
import {
    BUILTIN_STADIUMS,
    createStadiumRandomizer,
    getStadiumPhysics,
    randomizeStadiumDefinition,
} from "./stadiums/randomizer.mjs";

let starting = null;
let stopping = null;
let roomLinkTimer = null;

let state = {
    status: 'stopped', // Can be: stopped, starting, running, stopping, error
    status_message: 'Room is stopped.',
    room_url: null,
    browser: null,
    context: null,
    page: null,
    statsTracker: null,
};

let onStateUpdate = () => {}; // Placeholder for the callback

export function setStateUpdateCallback(callback) {
    if (typeof callback === 'function') {
        onStateUpdate = callback;
    }
}

function updateState(newState) {
    state = { ...state, ...newState };
    console.log(`[State Update] => ${state.status_message}`);
    onStateUpdate();
}

export async function loadBuiltinStadiums() {
    return Promise.all(BUILTIN_STADIUMS.map(async ({ name, file, sourceSha }) => {
        const url = new URL(`./stadiums/builtin/${file}`, import.meta.url);
        let source;
        try {
            source = await readFile(url, 'utf8');
        } catch (error) {
            throw new Error(`Failed to load built-in stadium (${file}): ${error.message}`, { cause: error });
        }

        let definition;
        try {
            definition = JSON.parse(source);
        } catch (error) {
            throw new Error(`Invalid JSON in built-in stadium (${file}): ${error.message}`, { cause: error });
        }
        if (definition.name !== name) {
            throw new Error(`Built-in stadium ${file} is named ${definition.name}, expected ${name}.`);
        }

        const blobSha = createHash('sha1')
            .update(`blob ${Buffer.byteLength(source)}\0${source}`)
            .digest('hex');
        if (blobSha !== sourceSha) {
            throw new Error(`Built-in stadium ${file} does not match its official source blob.`);
        }

        return { name, source };
    }));
}

export function getRoomState() {
    return {
        status: state.status,
        status_message: state.status_message,
        room_url: state.room_url,
    };
}

export function getStatsTracker() {
    return state.statsTracker;
}

async function initializeRoom(token = null) {
    if (!state.page) return;

    const page = state.page;
    await page.exposeFunction("onRoomLinkSet", (url) => {
        if (state.page !== page || state.status !== "starting") return;
        clearTimeout(roomLinkTimer);
        console.log("==================================================");
        console.log(`🎉 Haxball Room URL: ${url}`);
        console.log("==================================================");
        updateState({ room_url: url, status: 'running', status_message: 'Room is running successfully!' });
    });

    updateState({ status_message: 'Initializing Haxball room...' });

    const roomConfig = {
        roomName: "Jules's Awesome Haxball Room",
        maxPlayers: 12,
        public: false,
        noPlayer: true,
        token: token, // Pass the token here
    };

    let stadiumSource;
    try {
        stadiumSource = await readFile(new URL('./stadiums/rounded-fast.hbs', import.meta.url), 'utf8');
    } catch (error) {
        throw new Error(`Failed to load AAAAuto Arena stadium (stadiums/rounded-fast.hbs): ${error.message}`, { cause: error });
    }
    const builtinStadiums = await loadBuiltinStadiums();

    const diagnosticsFactorySource = `(${createDiagnostics.toString()})`;
    const goalAttributionFactorySource = `(${createGoalAttributionEngine.toString()})`;
    const competitionFactorySource = `(${createCompetition.toString()})`;
    const randomizerFactorySource = `(${createStadiumRandomizer.toString()})`;
    const randomizeDefinitionSource = `(${randomizeStadiumDefinition.toString()})`;
    const getPhysicsSource = `(${getStadiumPhysics.toString()})`;

    await page.evaluate(({
        config,
        goalAttributionFactorySource,
        stadiumSource,
        builtinStadiums,
        randomizerFactorySource,
        randomizeDefinitionSource,
        getPhysicsSource,
        competitionFactorySource,
        diagnosticsFactorySource,
    }) => {
        const room = window.HBInit(config);
        // The Headless API has no time-limit getter, so keep the last value
        // applied while the room is stopped for competition planning.
        let effectiveMatchTimeLimitMinutes = null;
        const setEffectiveMatchTimeLimit = minutes => {
            room.setTimeLimit(minutes);
            effectiveMatchTimeLimitMinutes = minutes;
        };
        const createGoalAttributionEngine = eval(goalAttributionFactorySource);
        const createStadiumRandomizer = eval(randomizerFactorySource);
        const randomizeStadiumDefinition = eval(randomizeDefinitionSource);
        const getStadiumPhysics = eval(getPhysicsSource);
        const stadiumRandomizer = createStadiumRandomizer({
            room,
            builtinStadiums,
            customStadiumSource: stadiumSource,
            randomizeDefinition: randomizeStadiumDefinition,
            getPhysics: getStadiumPhysics,
            isGameRunning: () => gameState.isGameRunning || room.getScores?.() != null,
        });
        const diagnostics = eval(diagnosticsFactorySource)();
        const cooldowns = new Map();
        const safeDiagnostic = fn => { try { return fn(); } catch (error) { console.error('[Diagnostics]', error); } };
        const playerInfo = player => player ? { id: player.id, name: player.name, team: player.team } : null;
        const event = (type, data = {}) => safeDiagnostic(() => diagnostics.event({ timestamp: Date.now(), matchTime: room.getScores?.()?.time ?? null, type, ...data }));
        const context = () => ({ stadium: stadiumRandomizer.getState(), scores: room.getScores?.() ?? null,
            algorithm: goalAttribution.getDebugState() });
        const sendReport = report => Promise.resolve().then(() => window.saveDiagnosticReport(report));
        let competition;
        // Install the callback before the initial asynchronous setter so the
        // randomizer can confirm the room's starting stadium before commands.
        room.onStadiumChange = (newStadiumName, byPlayer) => {
            event('stadiumChange', { stadium: newStadiumName, byPlayer: playerInfo(byPlayer) });
            stadiumRandomizer.onStadiumChange(newStadiumName, byPlayer);
            competition?.onStadiumChange(newStadiumName, byPlayer);
        };
        stadiumRandomizer.initializeStadium();
        room.setScoreLimit(0);
        setEffectiveMatchTimeLimit(3);
        room.onRoomLink = (url) => window.onRoomLinkSet(url);

        // Stats tracking state
        const goalAttribution = createGoalAttributionEngine({
            assistTimeWindowMs: 3000,
            diagnostics: config.goalAttributionDiagnostics === true,
        });

        let gameState = {
            isGameRunning: false,
            matchGoals: {}, // { auth: { name, team, goals, assists } }
            playerAuthMap: {}, // Map player.id -> { auth, name } (room.getPlayerList() doesn't include auth)
            finalScores: null, // Saved from onTeamVictory, null if draw/stopped early
        };

        competition = eval(competitionFactorySource)({
            room, randomizer: stadiumRandomizer,
            getAuth: id => gameState.playerAuthMap[id]?.auth,
            isRunning: () => gameState.isGameRunning || room.getScores?.() != null,
            getMatchDurationMinutes: () => effectiveMatchTimeLimitMinutes,
            maxPlayers: config.maxPlayers,
        });
        room.onPlayerTeamChange = (player, byPlayer) => {
            event('playerTeamChange', { player: playerInfo(player), byPlayer: playerInfo(byPlayer) });
            goalAttribution.breakPlayerContinuity(player.id, 'player-team-change');
            competition.onPlayerTeamChange(player, byPlayer);
        };

        // Admin management logic
        function updateAdmins() {
            const players = room.getPlayerList();
            if (players.length > 0 && !players.some(p => p.admin)) {
                room.setPlayerAdmin(players[0].id, true);
            }
        }

        // Helper: Record an immutable ball-touch snapshot for goal attribution.
        function recordBallTouch(player, source, position) {
            if (!gameState.isGameRunning) return false;
            if (player.team === 0) return false; // Skip spectators

            const authData = gameState.playerAuthMap[player.id] || {};
            const ballPosition = position || room.getBallPosition();
            const scores = room.getScores();
            const touch = {
                playerId: player.id,
                playerAuth: authData.auth || null,
                playerName: player.name,
                playerTeam: player.team,
                timestamp: Date.now(),
                matchTime: scores?.time ?? null,
                position: ballPosition ? { x: ballPosition.x, y: ballPosition.y } : null,
                source,
            };
            const recorded = goalAttribution.recordTouch(touch);
            if (recorded) {
                const { playerAuth, ...publicTouch } = touch;
                safeDiagnostic(() => diagnostics.event({ ...publicTouch, type: 'contact' }));
            }
            return recorded;
        }

        // Player join
        room.onPlayerJoin = (player) => {
            event('playerJoin', { player: playerInfo(player) });
            updateAdmins();

            if (room.getPlayerList().length === 1) {
                room.sendAnnouncement(`👋 Witaj! Admin: !comp start — zawody dla parzystej liczby graczy (2–${config.maxPlayers}), domyślnie z rewanżami.`, player.id, 0xFFFFFF, 'normal', 1);
                room.sendAnnouncement('⚙️ !comp mode single|rematch — wybór rewanżów; !comp time <minuty> — budżet (domyślnie 18 min). Ustaw przed startem.', player.id, 0xFFFFFF, 'normal', 0);
            }

            // Store player auth mapping (room.getPlayerList() doesn't include auth)
            if (player.auth) {
                gameState.playerAuthMap[player.id] = {
                    auth: player.auth,
                    name: player.name,
                };
            }

            // Only track players with valid auth (can be null if validation fails)
            if (window.statsOnPlayerJoin && player.auth) {
                window.statsOnPlayerJoin(player.auth, player.name);
            } else if (!player.auth) {
                console.log(`[Stats] Player joined without auth: ${player.name} (id: ${player.id})`);
            }
        };

        // Player leave
        room.onPlayerLeave = (player) => {
            event('playerLeave', { player: playerInfo(player) });
            cooldowns.delete(player.id);
            competition.onPlayerLeave(player);
            updateAdmins();

            // Remove from auth mapping
            if (gameState.playerAuthMap[player.id]) {
                delete gameState.playerAuthMap[player.id];
            }

            if (window.statsOnPlayerLeave && player.auth) {
                window.statsOnPlayerLeave(player.auth);
            }
        };

        // Game start
        room.onGameStart = (byPlayer) => {
            event('gameStart', { byPlayer: playerInfo(byPlayer) });
            stadiumRandomizer.onGameStart();
            gameState.isGameRunning = true;
            competition.onGameStart();
            goalAttribution.resetMatch();
            gameState.matchGoals = {};
            gameState.finalScores = { red: 0, blue: 0 }; // Initialize to 0:0 for draw tracking

            const allPlayers = room.getPlayerList();

            // Debug: Log all players and their state
            console.log(`[Stats] Game starting - Total players in room: ${allPlayers.length}`);
            allPlayers.forEach(p => {
                const authData = gameState.playerAuthMap[p.id];
                console.log(`  - Player: ${p.name}, Team: ${p.team}, HasAuth: ${!!authData}, ID: ${p.id}, Auth: ${authData?.auth || 'none'}`);
            });

            // Only include players with valid auth and in a team (use playerAuthMap)
            const players = allPlayers
                .filter(p => p.team !== 0 && gameState.playerAuthMap[p.id])
                .map(p => {
                    const authData = gameState.playerAuthMap[p.id];
                    return {
                        auth: authData.auth,
                        name: p.name,
                        team: p.team,
                    };
                });

            gameState.startPlayers = players;

            // Initialize match goals tracker
            players.forEach(p => {
                gameState.matchGoals[p.auth] = {
                    name: p.name,
                    team: p.team,
                    goals: 0,
                    assists: 0
                };
            });

            if (players.length === 0) {
                console.log('[Stats] WARNING: Match starting with 0 tracked players (all players lack auth or are spectators)');
            }

            // Announcement: Match started
            room.sendAnnouncement('🏁 MECZ ROZPOCZĘTY!', null, 0xFFFFFF, 'bold', 2);
            room.sendAnnouncement('🔴 Red vs Blue 🔵', null, 0xFFFFFF, 'normal', 1);

            if (window.statsOnGameStart) {
                window.statsOnGameStart(players);
            }
        };

        // Game stop
        room.onGameStop = (byPlayer) => {
            event('gameStop', { byPlayer: playerInfo(byPlayer) });
            if (!gameState.isGameRunning) return;
            gameState.isGameRunning = false;
            goalAttribution.resetPlay();

            console.log(`[Stats] [2/2] onGameStop fired - finalScores available: ${!!gameState.finalScores}`);

            // Use scores from onTeamVictory (getScores() returns null after game ends)
            // If no victory (draw/stopped early), try getScores() as fallback
            let scores = gameState.finalScores || room.getScores();

            if (!scores) {
                console.log('[Stats] ERROR: No scores available in onGameStop (game stopped early or draw?)');
                return;
            }

            console.log(`[Stats] Using scores - Red: ${scores.red}, Blue: ${scores.blue}, Source: ${gameState.finalScores ? 'onTeamVictory/onTeamGoal' : 'getScores()'}`);


            const allPlayers = room.getPlayerList();

            // Only include players with valid auth (use playerAuthMap)
            let redPlayers = allPlayers
                .filter(p => p.team === 1 && gameState.playerAuthMap[p.id])
                .map(p => {
                    const authData = gameState.playerAuthMap[p.id];
                    return {
                        auth: authData.auth,
                        name: p.name,
                    };
                });

            let bluePlayers = allPlayers
                .filter(p => p.team === 2 && gameState.playerAuthMap[p.id])
                .map(p => {
                    const authData = gameState.playerAuthMap[p.id];
                    return {
                        auth: authData.auth,
                        name: p.name,
                    };
                });

            if (competition.isMatchActive()) {
                redPlayers = gameState.startPlayers.filter(p => p.team === 1);
                bluePlayers = gameState.startPlayers.filter(p => p.team === 2);
            }

            // Announcement: Match ended
            room.sendAnnouncement('🏁 KONIEC MECZU!', null, 0xFFFFFF, 'bold', 2);
            room.sendAnnouncement(`🔴 Red ${scores.red} - ${scores.blue} Blue 🔵`, null, 0xFFFFFF, 'bold', 1);

            // Get top scorers from each team
            const redScorers = Object.values(gameState.matchGoals)
                .filter(p => p.team === 1 && p.goals > 0)
                .sort((a, b) => b.goals - a.goals);

            const blueScorers = Object.values(gameState.matchGoals)
                .filter(p => p.team === 2 && p.goals > 0)
                .sort((a, b) => b.goals - a.goals);

            // Display top scorers
            if (redScorers.length > 0 || blueScorers.length > 0) {
                room.sendAnnouncement('⚽ Top strzelcy:', null, 0xFFFFFF, 'normal', 1);

                if (redScorers.length > 0) {
                    const redText = redScorers.map(p => `${p.name} (${p.goals})`).join(', ');
                    room.sendAnnouncement(`  Red: ${redText}`, null, 0xFFFFFF, 'normal', 0);
                }

                if (blueScorers.length > 0) {
                    const blueText = blueScorers.map(p => `${p.name} (${p.goals})`).join(', ');
                    room.sendAnnouncement(`  Blue: ${blueText}`, null, 0xFFFFFF, 'normal', 0);
                }
            }

            if (window.statsOnGameStop) {
                Promise.resolve(window.statsOnGameStop({
                    scoreRed: scores.red,
                    scoreBlue: scores.blue,
                    redPlayers,
                    bluePlayers,
                })).catch(error => console.error("[Stats] Failed to save match:", error))
                    .finally(() => competition.onGameStop());
            } else {
                competition.onGameStop();
            }
        };

        // Team goal
        room.onTeamGoal = (team) => {
            const attribution = goalAttribution.resolveGoal({ scoringTeam: team, timestamp: Date.now() });
            const scorer = attribution.scorer;
            const assister = attribution.assister;
            const isOwnGoal = attribution.isOwnGoal;

            // Track goals for match summary only for stable auth identities.
            if (scorer?.auth && !isOwnGoal && gameState.matchGoals[scorer.auth]) {
                gameState.matchGoals[scorer.auth].goals++;
            }
            if (assister?.auth && gameState.matchGoals[assister.auth]) {
                gameState.matchGoals[assister.auth].assists++;
            }

            // Get current score for announcement (and save for onGameStop)
            const scores = room.getScores();
            if (scores) {
                gameState.finalScores = scores; // Keep updating latest scores
            }
            safeDiagnostic(() => {
                const timestamp = Date.now();
                const cleanPlayer = p => p ? { id: p.id, name: p.name, team: p.team } : null;
                const decision = { ...attribution, scorer: cleanPlayer(scorer), assister: cleanPlayer(assister) };
                diagnostics.event({ type: 'teamGoal', timestamp, matchTime: scores?.time ?? null, team, scores });
                diagnostics.decision({ timestamp, matchTime: scores?.time ?? null, team, scores, attribution: decision });
                if (attribution.type === 'unknown' || attribution.confidence === 'low') {
                    const report = diagnostics.report({ trigger: 'auto', timestamp, context: { ...context(), scoringTeam: team, reason: attribution.reason } });
                    sendReport(report).catch(error => console.error('[Diagnostics] Autosave failed:', error));
                }
            });
            const scoreText = scores ? `🔴 Red ${scores.red} - ${scores.blue} Blue 🔵` : 'Score unavailable';

            // Announcement: Goal
            if (isOwnGoal && scorer) {
                room.sendAnnouncement(`😱 SAMOBÓJ! ${scorer.name}`, null, 0xFFFFFF, 'bold', 2);
            } else if (scorer) {
                let goalText = `⚽ GOOOL! ${scorer.name}`;
                if (assister) {
                    goalText += ` - asysta: ${assister.name}`;
                }
                room.sendAnnouncement(goalText, null, 0xFFFFFF, 'bold', 2);
            } else {
                room.sendAnnouncement('⚽ GOOOL! Nie udało się ustalić strzelca', null, 0xFFFFFF, 'bold', 2);
            }
            room.sendAnnouncement(scoreText, null, 0xFFFFFF, 'normal', 1);

            if (window.statsOnTeamGoal) {
                window.statsOnTeamGoal(team, scorer, assister);
            }

            // Do not reset before resolving the goal; reset after so the next play starts clean.
            goalAttribution.resetPlay();
        };

        // Team victory - save final scores
        room.onTeamVictory = (scores) => {
            // Save scores for onGameStop (getScores() returns null after game ends)
            gameState.finalScores = scores;
            console.log(`[Stats] [1/2] onTeamVictory fired - Red: ${scores.red}, Blue: ${scores.blue}`);
        };

        // Player ball kick - track kicks (passes, shots)
        room.onPlayerBallKick = (player) => {
            recordBallTouch(player, 'kick');
        };

        // Game tick - track ball touches (deflections, dribbling)
        room.onGameTick = () => {
            if (!gameState.isGameRunning) return;

            const ballPosition = room.getBallPosition();
            const ballDisc = room.getDiscProperties(0);
            const ballVelocity = ballDisc && Number.isFinite(ballDisc.xspeed) && Number.isFinite(ballDisc.yspeed)
                ? { x: ballDisc.xspeed, y: ballDisc.yspeed } : null;
            const ballRadius = ballDisc?.radius;
            const timestamp = Date.now();
            const players = room.getPlayerList()
                .filter(player => player.team !== 0)
                .map(player => {
                    const disc = room.getPlayerDiscProperties(player.id);
                    return {
                        ...player,
                        playerAuth: gameState.playerAuthMap[player.id]?.auth ?? null,
                        disc,
                        playerRadius: disc?.radius,
                    };
                });

            safeDiagnostic(() => diagnostics.sample({ timestamp, matchTime: room.getScores?.()?.time ?? null,
                ball: ballDisc ? { x: ballDisc.x, y: ballDisc.y, xspeed: ballDisc.xspeed, yspeed: ballDisc.yspeed, radius: ballDisc.radius } : null,
                players: players.map(p => ({ ...playerInfo(p), disc: p.disc ? { x: p.disc.x, y: p.disc.y, xspeed: p.disc.xspeed, yspeed: p.disc.yspeed, radius: p.disc.radius } : null })) }));
            const contact = goalAttribution.selectClosestContact({
                ballPosition,
                ballRadius,
                players,
                timestamp,
            });

            goalAttribution.observeTick({
                timestamp,
                contact: contact?.player ?? null,
                contactCandidateIds: contact?.candidateIds ?? [],
                contactCandidateStates: contact?.candidateStates ?? [],
                ballVelocity,
                ballPosition,
            });
            if (contact?.player) {
                const { id, name, team } = contact.player;
                safeDiagnostic(() => diagnostics.event({ timestamp, matchTime: room.getScores?.()?.time ?? null,
                    type: 'contact', source: 'proximity', playerId: id, playerName: name, playerTeam: team,
                    position: ballPosition ? { x: ballPosition.x, y: ballPosition.y } : null,
                    candidateIds: contact.candidateIds, ballVelocity }));
            }
        };

        // Positions reset after a goal or manual reset: start fresh for the next play.
        room.onPositionsReset = () => {
            event('positionsReset');
            goalAttribution.resetPlay();
        };

        // Pause boundaries invalidate physical continuity, but keep the last
        // responsible player and assist history until the play resets.
        room.onGamePause = () => {
            goalAttribution.breakContinuity('game-paused');
            event('gamePause');
        };
        room.onGameUnpause = () => {
            goalAttribution.breakContinuity('game-unpaused');
            event('gameUnpause');
        };

        // Player chat - handle commands
        room.onPlayerChat = (player, message) => {
            const saveMatch = /^!save(?:\s|$)/i.exec(message.trim());
            if (saveMatch) {
                const now = Date.now();
                if (cooldowns.has(player.id) && now - cooldowns.get(player.id) < 30000) {
                    room.sendAnnouncement('Odczekaj 30 sekund przed kolejnym zgłoszeniem.', player.id, 0xFFFFFF, 'normal', 0);
                    return false;
                }
                cooldowns.set(player.id, now);
                const comment = message.trim().slice(saveMatch[0].length).trim().slice(0, 500);
                const report = safeDiagnostic(() => diagnostics.report({ trigger: 'manual', timestamp: now, comment,
                    context: { ...context(), reporter: playerInfo(player) } }));
                Promise.resolve().then(() => {
                    if (!report) throw new Error('Could not prepare report');
                    return sendReport(report);
                }).then(id => room.sendAnnouncement(`Zapisano diagnostykę #${id}`, player.id, 0xFFFFFF, 'normal', 0))
                    .catch(error => { console.error('[Diagnostics] Manual save failed:', error);
                        room.sendAnnouncement('Nie udało się zapisać diagnostyki.', player.id, 0xFFFFFF, 'normal', 0); });
                return false;
            }
            const competitionResponse = competition.handleCommand(player, message);
            if (competitionResponse !== null) {
                room.sendAnnouncement(competitionResponse, null, 0xFFFFFF, "normal", 1);
                return false;
            }
            const randomizerResponse = stadiumRandomizer.handleCommand(player, message);
            if (randomizerResponse !== null) {
                room.sendAnnouncement(`> ${message}`, null, 0xAAAAAA, "normal", 0);
                Promise.resolve(randomizerResponse).then(response => {
                    room.sendAnnouncement(response, null, 0xFFFFFF, "normal", 1);
                    room.sendAnnouncement('─────────────────────', null, 0xAAAAAA, "normal", 0);
                }).catch(error => {
                    console.error('[Stadium randomizer] Command failed:', error);
                    room.sendAnnouncement('❌ Stadium command failed unexpectedly.', null, 0xFFFFFF, "normal", 1);
                    room.sendAnnouncement('─────────────────────', null, 0xAAAAAA, "normal", 0);
                });
                return false;
            }

            if (!message.startsWith('!')) return true;

            // Only handle commands from players with valid auth (use playerAuthMap)
            const authData = gameState.playerAuthMap[player.id];
            if (!authData) {
                room.sendAnnouncement('❌ Statystyki niedostępne (brak auth)', player.id, 0xFFFFFF, "normal", 0);
                return false;
            }

            if (window.statsOnPlayerChat) {
                // Echo command in gray
                room.sendAnnouncement(`> ${message}`, null, 0xAAAAAA, "normal", 0);

                // Call async and handle response
                Promise.resolve(window.statsOnPlayerChat(authData.auth, message))
                    .then(msg => {
                        if (msg) {
                            room.sendAnnouncement(msg, null, 0xFFFFFF, "normal", 1);
                            // Separator after response
                            room.sendAnnouncement('─────────────────────', null, 0xAAAAAA, "normal", 0);
                        }
                    })
                    .catch(err => {
                        console.error('Error handling chat command:', err);
                    });
                return false; // Prevent message from showing in chat
            }

            return true;
        };
    }, {
        config: roomConfig,
        goalAttributionFactorySource,
        stadiumSource,
        builtinStadiums,
        randomizerFactorySource,
        randomizeDefinitionSource,
        getPhysicsSource,
        competitionFactorySource,
        diagnosticsFactorySource,
    });

    if (state.status === 'starting') {
        updateState({ status_message: 'Room script executed. Waiting for room link...' });
    }
}

export async function start(token) {
    if (!token) throw new Error('A reCAPTCHA token is required to start the room.');
    if (state.status !== 'stopped' || starting || stopping) {
        throw new Error(`Cannot start room when status is ${state.status}.`);
    }

    updateState({ status: 'starting', status_message: 'Launching local Chromium...' });
    const checkStarting = () => {
        if (state.status === 'stopping') throw new Error('Room startup cancelled.');
    };

    starting = (async () => {
        const browser = await chromium.launch({
            headless: true,
            chromiumSandbox: false, // Accepted trade-off: non-root, ordinary Docker isolation.
            timeout: 20000,
        });
        updateState({ browser });
        browser.on('disconnected', () => {
            if (state.browser === browser && state.status !== 'stopping') {
                void stop('Browser disconnected.').catch(console.error);
            }
        });
        checkStarting();

        const context = await browser.newContext();
        updateState({ context });
        checkStarting();
        const page = await context.newPage();
        updateState({ page, status_message: 'Navigating to Haxball headless URL...' });
        page.on('close', () => {
            if (state.page === page && state.status !== 'stopping') {
                void stop('Page was closed.').catch(console.error);
            }
        });
        page.on('crash', () => {
            if (state.page === page && state.status !== 'stopping') {
                void stop('Page crashed.').catch(console.error);
            }
        });
        page.on('console', msg => console.log(`[Browser]: ${msg.text()}`));
        checkStarting();

        await page.goto('https://html5.haxball.com/headless', { timeout: 30000 });
        checkStarting();
        updateState({ status_message: 'Waiting for Haxball to load...' });
        await page.waitForFunction(() => window.HBInit, null, { timeout: 30000 });
        checkStarting();

        updateState({ status_message: 'Initializing stats tracker...' });
        const statsTracker = new HaxballStatsTracker(page, './data/stats.db');
        updateState({ statsTracker });
        await statsTracker.initialize();
        checkStarting();
        await initializeRoom(token);
        checkStarting();
        if (state.status === 'starting') {
            roomLinkTimer = setTimeout(() => {
                if (state.page === page && state.status === 'starting') {
                    void stop('Timed out waiting for room link.').catch(console.error);
                }
            }, 30000);
        }
    })();

    try {
        await starting;
    } catch (error) {
        console.error('Room startup failed:', error);
        // Release the startup promise before waiting for cleanup.
        starting = null;
        await stop(`Error during startup: ${error.message}`);
        throw error;
    } finally {
        starting = null;
    }
}

export function stop(reason = 'Room stopped by admin.') {
    if (stopping) return stopping;
    if (state.status === 'stopped') return Promise.resolve();

    updateState({ status: 'stopping', status_message: `Stopping room: ${reason}` });
    clearTimeout(roomLinkTimer);
    roomLinkTimer = null;

    // Closing an acquired browser interrupts pending navigation/evaluation.
    // Wait for startup too, so a browser acquired during cancellation cannot leak.
    const pending = starting;
    stopping = (async () => {
        try {
            if (state.browser) await state.browser.close();
        } catch (error) {
            console.error('Error interrupting browser:', error);
        }
        if (pending) await pending.catch(() => {});
        const { browser, context, statsTracker } = state;
        let cleanupError;
        try {
            if (context && browser?.isConnected()) await context.close();
        } catch (error) {
            console.error('Error closing browser context:', error);
        }
        try {
            if (browser) await browser.close();
        } catch (error) {
            cleanupError = error;
            console.error('Error closing browser:', error);
        }
        try {
            statsTracker?.close();
        } catch (error) {
            cleanupError ??= error;
            console.error('Error closing stats tracker:', error);
        }
        if (cleanupError || browser?.isConnected()) {
            updateState({ status: 'error', room_url: null, status_message: 'Cleanup failed; restart Hax container before starting another room.' });
            throw cleanupError ?? new Error('Browser is still connected.');
        }
        updateState({
            status: 'stopped',
            status_message: reason,
            room_url: null,
            browser: null,
            context: null,
            page: null,
            statsTracker: null,
        });
    })().finally(() => { stopping = null; });
    return stopping;
}
