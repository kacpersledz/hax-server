// Runs inside the headless browser; keep this factory self-contained.
export function createCompetition({
    room,
    randomizer,
    getAuth,
    isRunning,
    getMatchDurationMinutes,
    maxPlayers = 12,
    random = Math.random,
}) {
    let mode = 'rematch', timeBudgetMinutes = 18, series = null, generation = 0, applyingTeams = false;
    const playerCapacity = Number.isInteger(maxPlayers) && maxPlayers > 0 ? maxPlayers : 12;
    const say = text => room.sendAnnouncement(text, null, 0xFFFFFF, 'normal', 1);
    const help = 'Przywróć uczestników do właściwych drużyn i użyj !comp resume. !comp stop kończy zawody.';
    const players = () => room.getPlayerList();
    const formatMinutes = value => {
        if (Number.isInteger(value) || value >= 1e21) return String(value);
        return String(Number(value.toFixed(2)));
    };
    const randomIndex = length => {
        const value = random();
        const bounded = Number.isFinite(value) ? Math.min(Math.max(value, 0), 1 - Number.EPSILON) : 0;
        return Math.floor(bounded * length);
    };

    function generateArrangements(participants) {
        const teamSize = participants.length / 2;
        const arrangements = [];

        // Fix participant zero to the first side so mirrored partitions appear once.
        function chooseSide(start, remaining, firstSide) {
            if (remaining === 0) {
                const selected = new Set(firstSide);
                const secondSide = participants.map((_, index) => index).filter(index => !selected.has(index));
                arrangements.push({
                    memberIndexes: [firstSide, secondSide],
                    teams: [firstSide.map(index => participants[index]), secondSide.map(index => participants[index])],
                });
                return;
            }
            for (let index = start; index <= participants.length - remaining; index++) {
                chooseSide(index + 1, remaining - 1, [...firstSide, index]);
            }
        }

        chooseSide(1, teamSize - 1, [0]);
        return arrangements;
    }

    function selectDiverseArrangements(arrangements, count) {
        const remaining = [...arrangements];
        const selected = [];
        const teammateCounts = new Map();
        const pairKey = (left, right) => left < right ? `${left}:${right}` : `${right}:${left}`;

        function forEachPair(arrangement, callback) {
            for (const side of arrangement.memberIndexes) {
                for (let left = 0; left < side.length; left++) {
                    for (let right = left + 1; right < side.length; right++) {
                        callback(pairKey(side[left], side[right]));
                    }
                }
            }
        }

        function addArrangement(arrangement) {
            forEachPair(arrangement, key => teammateCounts.set(key, (teammateCounts.get(key) || 0) + 1));
            selected.push(arrangement);
        }

        function scoreArrangement(arrangement) {
            let score = 0;
            forEachPair(arrangement, key => {
                const count = teammateCounts.get(key) || 0;
                score += (count + 1) ** 2 - count ** 2;
            });
            return score;
        }

        addArrangement(remaining.splice(randomIndex(remaining.length), 1)[0]);
        while (selected.length < count) {
            let bestScore = Infinity;
            const bestIndexes = [];
            for (let index = 0; index < remaining.length; index++) {
                const score = scoreArrangement(remaining[index]);
                if (score < bestScore) {
                    bestScore = score;
                    bestIndexes.length = 0;
                    bestIndexes.push(index);
                } else if (score === bestScore) {
                    bestIndexes.push(index);
                }
            }
            const chosenIndex = bestIndexes.length === 1 ? bestIndexes[0] : bestIndexes[randomIndex(bestIndexes.length)];
            addArrangement(remaining.splice(chosenIndex, 1)[0]);
        }
        return selected;
    }

    const validTeams = () => {
        if (!series || !series.teams) return false;
        const roster = players();
        const expectedTeamByAuth = new Map();
        series.teams.forEach((side, index) => side.forEach(auth => expectedTeamByAuth.set(auth, index + 1)));
        const participantCounts = new Map();
        for (const player of roster) {
            const auth = getAuth(player.id);
            if (expectedTeamByAuth.has(auth)) participantCounts.set(auth, (participantCounts.get(auth) || 0) + 1);
            else if (player.team !== 0) return false;
        }
        return series.participants.every(auth => participantCounts.get(auth) === 1)
            && roster.filter(player => player.team !== 0).length === series.participants.length
            && roster.every(player => {
                const auth = getAuth(player.id);
                return !expectedTeamByAuth.has(auth) || player.team === expectedTeamByAuth.get(auth);
            });
    };

    function pause(reason) {
        if (!series) return;
        series.paused = true;
        generation++;
        say(`⚠️ Zawody wstrzymane: ${reason} ${help}`);
    }

    function nextTeams() {
        return series.schedule[series.index].teams.map(side => [...side]);
    }

    async function prepare() {
        if (!series || series.paused) return;
        if (series.index >= series.schedule.length) {
            say(`🏁 Koniec zawodów — rozegrano ${series.schedule.length} meczów.`);
            series = null;
            return;
        }
        const current = series, token = ++generation;
        current.teams = nextTeams();
        const match = current.schedule[current.index];
        let announcement;
        if (current.index === 0) {
            const teamSize = current.participants.length / 2;
            announcement = `🏆 Początek zawodów — ${current.participants.length} uczestników (${teamSize}v${teamSize}), tryb: ${current.mode}, zaplanowano ${current.schedule.length} meczów; około ${formatMinutes(current.estimatedPlayingTimeMinutes)} min regulaminowego czasu gry.`;
        } else if (match.rematch) {
            announcement = `🔁 Rewanż — mecz ${current.index + 1}/${current.schedule.length}.`;
        } else {
            announcement = `🔀 Zmiana składów — mecz ${current.index + 1}/${current.schedule.length}.`;
        }
        say(`${announcement} Losuję fizykę…`);
        applyingTeams = true;
        try {
            for (const player of players()) {
                const auth = getAuth(player.id);
                const team = current.teams.findIndex(side => side.includes(auth)) + 1;
                if (player.team !== team) room.setPlayerTeam(player.id, team);
            }
        } finally { applyingTeams = false; }
        // Team changes can be delivered asynchronously by the room.
        await new Promise(resolve => setTimeout(resolve, 0));
        if (series !== current || generation !== token || current.paused) return;
        if (!validTeams()) return pause('nie udało się ustawić składów.');
        const response = await randomizer.handleCommand({ admin: true }, '!r');
        if (series !== current || generation !== token || current.paused) return;
        const state = randomizer.getState();
        if (!String(response).startsWith('🎲') || !state.randomized || state.pending || state.unconfirmed || !state.stadiumIdentityKnown) return pause(`losowanie fizyki nie powiodło się. ${response}`);
        if (!validTeams() || isRunning()) return pause('stan pokoju zmienił się przed startem.');
        say(response);
        current.expectedStart = true;
        room.startGame();
    }

    function handleCommand(player, message) {
        const command = /^!comp(?:\s+(.*))?$/i.exec(message.trim());
        if (!command) return null;
        if (!player.admin) return '❌ Tylko admin może sterować zawodami.';
        const arg = (command[1] || 'status').toLowerCase().trim();
        if (arg === 'status') {
            if (!series) return `🏆 Zawody nieaktywne. Tryb: ${mode}; budżet: ${timeBudgetMinutes} min.`;
            const teamSize = series.participants.length / 2;
            return `🏆 Mecz ${series.index + 1}/${series.schedule.length}; ${series.participants.length} uczestników (${teamSize}v${teamSize}); układy: ${series.arrangementCount}; tryb: ${series.mode}; budżet: ${series.timeBudgetMinutes} min; ${series.paused ? 'wstrzymane' : 'aktywne'}.`;
        }
        if (/^time(?:\s|$)/.test(arg)) {
            if (series) return '⚠️ Zmień budżet po zakończeniu zawodów.';
            const timeCommand = /^time\s+(\S+)$/.exec(arg);
            if (!timeCommand || !/^\d+$/.test(timeCommand[1])) return '⚠️ Podaj dodatnią, całkowitą liczbę minut, np. !comp time 18.';
            const minutes = Number(timeCommand[1]);
            if (!Number.isFinite(minutes) || !Number.isInteger(minutes) || minutes <= 0) return '⚠️ Podaj dodatnią, całkowitą liczbę minut, np. !comp time 18.';
            timeBudgetMinutes = minutes;
            return `✅ Budżet zawodów: ${timeBudgetMinutes} min.`;
        }
        if (arg === 'mode single' || arg === 'mode rematch') {
            if (series) return '⚠️ Zmień tryb po zakończeniu zawodów.';
            mode = arg.split(' ')[1];
            return `✅ Tryb zawodów: ${mode}.`;
        }
        if (arg === 'start') {
            if (series) return '⚠️ Zawody już trwają.';
            if (isRunning()) return '⚠️ Zatrzymaj mecz przed rozpoczęciem zawodów.';
            const roster = players();
            if (roster.length < 2) return '⚠️ Do zawodów potrzeba co najmniej dwóch graczy.';
            if (roster.length > playerCapacity) return `⚠️ W zawodach może uczestniczyć maksymalnie ${playerCapacity} graczy.`;
            if (roster.length % 2 !== 0) return `⚠️ Liczba uczestników musi być parzysta (od 2 do ${playerCapacity}).`;
            const identities = roster.map(player => getAuth(player.id));
            if (identities.some(auth => typeof auth !== 'string' || auth.length === 0 || auth.trim() !== auth)
                || new Set(identities).size !== identities.length) {
                return '⚠️ Każdy uczestnik musi mieć poprawny i unikalny auth.';
            }
            let matchDurationMinutes = null;
            try {
                if (typeof getMatchDurationMinutes === 'function') matchDurationMinutes = getMatchDurationMinutes();
            } catch { /* Treat an unavailable time-limit getter as unknown. */ }
            if (typeof matchDurationMinutes !== 'number' || !Number.isFinite(matchDurationMinutes) || matchDurationMinutes <= 0) {
                return '⚠️ Nie można rozpocząć zawodów: limit czasu meczu jest nieznany, nieprawidłowy lub nielimitowany.';
            }

            const arrangements = generateArrangements(identities);
            const matchesPerArrangement = mode === 'rematch' ? 2 : 1;
            const arrangementsAllowedByBudget = Math.floor(timeBudgetMinutes / (matchDurationMinutes * matchesPerArrangement));
            if (arrangementsAllowedByBudget < 1) {
                return `⚠️ Budżet ${timeBudgetMinutes} min nie wystarcza na ${matchesPerArrangement === 2 ? 'układ z rewanżem' : 'jeden układ'} (${formatMinutes(matchDurationMinutes * matchesPerArrangement)} min).`;
            }
            const arrangementCount = Math.min(arrangements.length, arrangementsAllowedByBudget);
            const selected = selectDiverseArrangements(arrangements, arrangementCount);
            const schedule = [];
            for (const arrangement of selected) {
                const teams = arrangement.teams.map(side => [...side]);
                if (random() >= 0.5) teams.reverse();
                schedule.push({ teams, rematch: false });
                if (mode === 'rematch') schedule.push({ teams: [teams[1].slice(), teams[0].slice()], rematch: true });
            }
            series = {
                participants: identities,
                schedule,
                arrangementCount,
                mode,
                timeBudgetMinutes,
                matchDurationMinutes,
                estimatedPlayingTimeMinutes: schedule.length * matchDurationMinutes,
                index: 0,
                teams: null,
                paused: false,
                expectedStart: false,
                matchActive: false,
            };
            void prepare();
            return '🏆 Rozpoczynam zawody.';
        }
        if (arg === 'stop') {
            if (!series) return '⚠️ Zawody nie trwają.';
            generation++;
            series = null;
            return '🏁 Zawody zakończone przez admina.';
        }
        if (arg === 'pause') {
            if (!series) return '⚠️ Zawody nie trwają.';
            pause('decyzja admina.');
            return '⏸️ Zawody wstrzymane.';
        }
        if (arg === 'resume') {
            if (!series || !series.paused) return '⚠️ Zawody nie są wstrzymane.';
            if (!validTeams()) return `⚠️ Składy nie są przywrócone. ${help}`;
            series.paused = false;
            if (!isRunning()) void prepare();
            return '▶️ Zawody wznowione.';
        }
        return 'Komendy: !comp start, !comp stop, !comp pause, !comp resume, !comp status, !comp mode single|rematch, !comp time <minuty>.';
    }

    return {
        handleCommand,
        isMatchActive() { return !!series?.matchActive; },
        onGameStart() {
            if (!series) return;
            if (!series.expectedStart) { pause('mecz uruchomiono ręcznie.'); return; }
            series.expectedStart = false;
            series.matchActive = true;
        },
        onGameStop() {
            if (!series || !series.matchActive) return;
            series.matchActive = false;
            series.index++;
            if (!series.paused) void prepare();
        },
        onPlayerLeave(player) { if (series && series.participants.includes(getAuth(player.id))) pause('uczestnik opuścił pokój.'); },
        onPlayerTeamChange(player, byPlayer) { if (series && !applyingTeams && byPlayer && !validTeams()) pause('zmieniono skład.'); },
        onStadiumChange(name, byPlayer) { if (series && byPlayer) pause('ręcznie zmieniono stadion.'); },
    };
}
