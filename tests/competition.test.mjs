import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createCompetition } from '../competition/controller.mjs';

function harness(options = {}) {
    const playerCount = options.playerCount ?? 4;
    const roster = Array.from({ length: playerCount }, (_, index) => ({ id: index + 1, team: 0, admin: index === 0 }));
    const authById = new Map(roster.map((player, index) => [player.id, options.authes ? options.authes[index] : String(player.id)]));
    const announcements = [], lineups = [], physicsCalls = [];
    const duration = Object.hasOwn(options, 'duration') ? options.duration : 3;
    const randomValues = [...(options.randomValues || [])];
    const random = options.random || (() => randomValues.length ? randomValues.shift() : 0);
    let running = false, controller;
    const room = {
        getPlayerList: () => roster,
        sendAnnouncement(message) { announcements.push(message); },
        setPlayerTeam(id, team) { roster.find(player => player.id === id).team = team; },
        startGame() {
            running = true;
            lineups.push(roster.map(player => ({ id: player.id, team: player.team })));
            controller.onGameStart();
        },
    };
    const randomizer = {
        async handleCommand(_player, command) {
            physicsCalls.push({ command, matchesStarted: lineups.length });
            return options.randomizerResponse ?? '🎲 randomized';
        },
        getState: () => options.randomizerState ?? ({ randomized: true, pending: false, unconfirmed: false, stadiumIdentityKnown: true }),
    };
    const factory = options.factory ?? createCompetition;
    controller = factory({
        room,
        randomizer,
        getAuth: id => authById.get(id),
        isRunning: () => running,
        getMatchDurationMinutes: () => typeof duration === 'function' ? duration() : duration,
        maxPlayers: options.maxPlayers ?? 12,
        random,
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    return {
        roster, authById, announcements, lineups, physicsCalls, controller, room, settle,
        stopMatch() {
            running = false;
            controller.onGameStop();
        },
        changeTeam(id, team, byPlayerId = 1) {
            const player = roster.find(candidate => candidate.id === id);
            player.team = team;
            controller.onPlayerTeamChange(player, roster.find(candidate => candidate.id === byPlayerId) || null);
        },
        addPlayer({ id, auth, team = 0, admin = false }) {
            const player = { id, team, admin };
            roster.push(player);
            authById.set(id, auth);
            return player;
        },
        removePlayer(id) {
            const index = roster.findIndex(player => player.id === id);
            const [player] = roster.splice(index, 1);
            controller.onPlayerLeave(player);
            authById.delete(id);
            return player;
        },
    };
}

async function playMatches(h, count) {
    await h.settle();
    for (let index = 0; index < count; index++) {
        assert.ok(h.lineups[index], `match ${index + 1} should have started`);
        h.stopMatch();
        await h.settle();
    }
}

function teamMembers(lineup) {
    return [1, 2].map(team => lineup.filter(player => player.team === team).map(player => player.id).sort((a, b) => a - b));
}

function arrangementKey(lineup) {
    return teamMembers(lineup).map(side => side.join(',')).sort().join('|');
}

function assertBalancedCoverage(lineup, expectedIds) {
    const [red, blue] = teamMembers(lineup);
    assert.equal(red.length, expectedIds.length / 2);
    assert.equal(blue.length, expectedIds.length / 2);
    assert.deepEqual([...red, ...blue].sort((a, b) => a - b), [...expectedIds].sort((a, b) => a - b));
}

function allBalancedArrangements(playerCount) {
    const arrangements = [];
    const teamSize = playerCount / 2;
    function choose(start, needed, red) {
        if (needed === 0) {
            const selected = new Set(red);
            arrangements.push([red, Array.from({ length: playerCount }, (_, index) => index + 1).filter(id => !selected.has(id))]);
            return;
        }
        for (let id = start; id <= playerCount - needed + 1; id++) choose(id + 1, needed - 1, [...red, id]);
    }
    choose(2, teamSize - 1, [1]);
    return arrangements;
}

function teammatePairCounts(lineups) {
    const counts = new Map();
    for (const lineup of lineups) {
        for (const side of teamMembers(lineup)) {
            for (let left = 0; left < side.length; left++) {
                for (let right = left + 1; right < side.length; right++) {
                    const key = `${side[left]}:${side[right]}`;
                    counts.set(key, (counts.get(key) || 0) + 1);
                }
            }
        }
    }
    return counts;
}

function incrementalPairScore(arrangement, counts) {
    let score = 0;
    for (const side of arrangement) {
        for (let left = 0; left < side.length; left++) {
            for (let right = left + 1; right < side.length; right++) {
                const key = `${side[left]}:${side[right]}`;
                const count = counts.get(key) || 0;
                score += (count + 1) ** 2 - count ** 2;
            }
        }
    }
    return score;
}

test('default competition budget is 18 minutes and configuration persists between competitions', async () => {
    const h = harness();
    assert.match(h.controller.handleCommand(h.roster[0], '!comp status'), /budżet: 18 min/);
    assert.match(h.controller.handleCommand(h.roster[0], '!comp time 11'), /Budżet zawodów: 11 min/);
    h.controller.handleCommand(h.roster[0], '!comp start');
    assert.match(h.controller.handleCommand(h.roster[0], '!comp time 9'), /po zakończeniu/);
    h.controller.handleCommand(h.roster[0], '!comp stop');
    await h.settle();
    assert.match(h.controller.handleCommand(h.roster[0], '!comp status'), /budżet: 11 min/);
});

test('only even rosters of 2 through the configured capacity may start', () => {
    for (const [playerCount, pattern] of [
        [0, /co najmniej dwóch/],
        [1, /co najmniej dwóch/],
        [3, /musi być parzysta/],
        [13, /maksymalnie 12/],
    ]) {
        const h = harness({ playerCount });
        assert.match(h.controller.handleCommand(h.roster[0] || { admin: true }, '!comp start'), pattern);
    }
    const limited = harness({ playerCount: 6, maxPlayers: 4 });
    assert.match(limited.controller.handleCommand(limited.roster[0], '!comp start'), /maksymalnie 4/);
});

test('each participant must have a valid unique auth identity', () => {
    for (const authes of [
        ['same', 'same', 'third', 'fourth'],
        ['one', '', 'three', 'four'],
        ['one', undefined, 'three', 'four'],
        ['one', ' two ', 'three', 'four'],
    ]) {
        const h = harness({ authes });
        assert.match(h.controller.handleCommand(h.roster[0], '!comp start'), /poprawny i unikalny auth/);
    }
});

test('all supported player counts have the expected number of unique balanced arrangements', async () => {
    const counts = new Map([[2, 1], [4, 3], [6, 10], [8, 35], [10, 126], [12, 462]]);
    for (const [playerCount, arrangementCount] of counts) {
        const h = harness({ playerCount });
        h.controller.handleCommand(h.roster[0], '!comp mode single');
        h.controller.handleCommand(h.roster[0], '!comp time 10000');
        h.controller.handleCommand(h.roster[0], '!comp start');
        const status = h.controller.handleCommand(h.roster[0], '!comp status');
        assert.match(status, new RegExp(`Mecz 1/${arrangementCount};`));
        assert.match(status, new RegExp(`układy: ${arrangementCount};`));
        h.controller.handleCommand(h.roster[0], '!comp stop');
        await h.settle();
    }
});

test('default schedules match the 18-minute budget for every supported team size', async () => {
    const expected = new Map([
        [2, { single: 1, rematch: 2 }],
        [4, { single: 3, rematch: 6 }],
        [6, { single: 6, rematch: 6 }],
        [8, { single: 6, rematch: 6 }],
        [10, { single: 6, rematch: 6 }],
        [12, { single: 6, rematch: 6 }],
    ]);
    for (const [playerCount, modes] of expected) {
        for (const [mode, matchCount] of Object.entries(modes)) {
            const h = harness({ playerCount });
            if (mode === 'single') h.controller.handleCommand(h.roster[0], '!comp mode single');
            h.controller.handleCommand(h.roster[0], '!comp start');
            const status = h.controller.handleCommand(h.roster[0], '!comp status');
            assert.match(status, new RegExp(`Mecz 1/${matchCount};`));
            assert.match(status, /budżet: 18 min/);
            h.controller.handleCommand(h.roster[0], '!comp stop');
            await h.settle();
        }
    }
});

test('selected arrangements cover every participant, have equal teams, and do not repeat except as rematches', async () => {
    for (const playerCount of [2, 4, 6, 8, 10, 12]) {
        const h = harness({ playerCount });
        const matchCount = playerCount === 2 ? 2 : playerCount === 4 || playerCount >= 6 ? 6 : 0;
        h.controller.handleCommand(h.roster[0], '!comp start');
        await playMatches(h, matchCount);
        const participantIds = Array.from({ length: playerCount }, (_, index) => index + 1);
        const uniqueKeys = [];
        for (let index = 0; index < h.lineups.length; index += 2) {
            const first = h.lineups[index], rematch = h.lineups[index + 1];
            assertBalancedCoverage(first, participantIds);
            assertBalancedCoverage(rematch, participantIds);
            assert.equal(arrangementKey(first), arrangementKey(rematch));
            assert.deepEqual(teamMembers(rematch), [teamMembers(first)[1], teamMembers(first)[0]]);
            uniqueKeys.push(arrangementKey(first));
        }
        assert.equal(new Set(uniqueKeys).size, uniqueKeys.length, 'selected unique arrangements must not repeat');
        assert.equal(h.lineups.length, matchCount);
    }
});

test('the default 2v2 rematch schedule retains all three partnerships and swaps sides', async () => {
    const h = harness();
    h.controller.handleCommand(h.roster[0], '!comp start');
    await playMatches(h, 6);
    const firstMatches = [h.lineups[0], h.lineups[2], h.lineups[4]];
    assert.equal(new Set(firstMatches.map(arrangementKey)).size, 3);
    for (let index = 0; index < 6; index += 2) {
        assert.deepEqual(teamMembers(h.lineups[index + 1]), [teamMembers(h.lineups[index])[1], teamMembers(h.lineups[index])[0]]);
    }
    assert.match(h.announcements.join(' '), /4 uczestników \(2v2\).*6 meczów.*18 min/);
    assert.match(h.announcements.at(-1), /Koniec zawodów/);
});

test('custom budgets and match durations determine schedules without a fixed three-minute assumption', () => {
    const single = harness({ playerCount: 6 });
    single.controller.handleCommand(single.roster[0], '!comp mode single');
    single.controller.handleCommand(single.roster[0], '!comp time 9');
    single.controller.handleCommand(single.roster[0], '!comp start');
    assert.match(single.controller.handleCommand(single.roster[0], '!comp status'), /Mecz 1\/3;.*budżet: 9 min/);
    single.controller.handleCommand(single.roster[0], '!comp stop');

    const rematch = harness({ playerCount: 6 });
    rematch.controller.handleCommand(rematch.roster[0], '!comp time 9');
    rematch.controller.handleCommand(rematch.roster[0], '!comp start');
    assert.match(rematch.controller.handleCommand(rematch.roster[0], '!comp status'), /Mecz 1\/2;.*układy: 1/);
    rematch.controller.handleCommand(rematch.roster[0], '!comp stop');

    const twoMinuteMatches = harness({ playerCount: 6, duration: 2 });
    twoMinuteMatches.controller.handleCommand(twoMinuteMatches.roster[0], '!comp time 10');
    twoMinuteMatches.controller.handleCommand(twoMinuteMatches.roster[0], '!comp start');
    assert.match(twoMinuteMatches.controller.handleCommand(twoMinuteMatches.roster[0], '!comp status'), /Mecz 1\/4;.*układy: 2/);
    assert.match(twoMinuteMatches.announcements[0], /około 8 min regulaminowego czasu gry/);
    twoMinuteMatches.controller.handleCommand(twoMinuteMatches.roster[0], '!comp stop');
});

test('invalid time arguments and changes during an active competition are rejected', () => {
    const h = harness();
    for (const command of ['!comp time', '!comp time 0', '!comp time -1', '!comp time 1.5', '!comp time Infinity', '!comp time 2x', '!comp time 2 3']) {
        assert.match(h.controller.handleCommand(h.roster[0], command), /dodatnią, całkowitą/);
    }
    assert.match(h.controller.handleCommand({ admin: false }, '!comp time 12'), /Tylko admin/);
    h.controller.handleCommand(h.roster[0], '!comp start');
    assert.match(h.controller.handleCommand(h.roster[0], '!comp time 12'), /po zakończeniu/);
    h.controller.handleCommand(h.roster[0], '!comp pause');
    assert.match(h.controller.handleCommand(h.roster[0], '!comp time 12'), /po zakończeniu/);
    h.controller.handleCommand(h.roster[0], '!comp stop');
});

test('starting is rejected when duration is unlimited, unavailable, invalid, or unreadable', () => {
    for (const duration of [0, null, undefined, -1, NaN, Infinity, '3', () => { throw new Error('unavailable'); }]) {
        const h = harness({ duration });
        assert.match(h.controller.handleCommand(h.roster[0], '!comp start'), /limit czasu meczu jest nieznany, nieprawidłowy lub nielimitowany/);
    }
});

test('the budget must fit one complete arrangement and its rematch when selected', () => {
    const single = harness({ playerCount: 4 });
    single.controller.handleCommand(single.roster[0], '!comp mode single');
    single.controller.handleCommand(single.roster[0], '!comp time 2');
    assert.match(single.controller.handleCommand(single.roster[0], '!comp start'), /nie wystarcza.*jeden układ/);

    const rematch = harness({ playerCount: 4 });
    rematch.controller.handleCommand(rematch.roster[0], '!comp time 5');
    assert.match(rematch.controller.handleCommand(rematch.roster[0], '!comp start'), /nie wystarcza.*układ z rewanżem/);
});

test('greedy selection minimizes repeated teammate pairings and randomly breaks equal-score ties', async () => {
    async function run(tieRandom) {
        const h = harness({ playerCount: 6, randomValues: [0, 0.1, tieRandom, 0.1, 0.1, 0.1] });
        h.controller.handleCommand(h.roster[0], '!comp mode single');
        h.controller.handleCommand(h.roster[0], '!comp time 9');
        h.controller.handleCommand(h.roster[0], '!comp start');
        await playMatches(h, 3);
        return h.lineups;
    }

    const firstRun = await run(0), secondRun = await run(0.99);
    assert.equal(arrangementKey(firstRun[0]), arrangementKey(secondRun[0]));
    assert.equal(arrangementKey(firstRun[1]), arrangementKey(secondRun[1]));
    const selectedKeys = new Set(firstRun.slice(0, 2).map(arrangementKey));
    const counts = teammatePairCounts(firstRun.slice(0, 2));
    const candidates = allBalancedArrangements(6).filter(arrangement => {
        const fakeLineup = [
            ...arrangement[0].map(id => ({ id, team: 1 })),
            ...arrangement[1].map(id => ({ id, team: 2 })),
        ];
        return !selectedKeys.has(arrangementKey(fakeLineup));
    });
    const minimumScore = Math.min(...candidates.map(arrangement => incrementalPairScore(arrangement, counts)));
    const optimal = candidates.filter(arrangement => incrementalPairScore(arrangement, counts) === minimumScore);
    assert.ok(optimal.length > 1, 'this fixture must contain equal-score candidates');
    for (const lineups of [firstRun, secondRun]) {
        const thirdKey = arrangementKey(lineups[2]);
        assert.ok(optimal.some(arrangement => {
            const fakeLineup = [...arrangement[0].map(id => ({ id, team: 1 })), ...arrangement[1].map(id => ({ id, team: 2 }))];
            return arrangementKey(fakeLineup) === thirdKey;
        }), 'third arrangement must have the minimum incremental squared-pair score');
    }
    assert.notEqual(arrangementKey(firstRun[2]), arrangementKey(secondRun[2]), 'random tie values should choose different equal-score candidates');
});

test('single-mode initial side orientation is randomized', async () => {
    const h = harness({ randomValues: [0, 0.9] });
    h.controller.handleCommand(h.roster[0], '!comp mode single');
    h.controller.handleCommand(h.roster[0], '!comp time 3');
    h.controller.handleCommand(h.roster[0], '!comp start');
    await h.settle();
    assert.equal(h.lineups[0].find(player => player.id === 1).team, 2);
    h.controller.handleCommand(h.roster[0], '!comp stop');
    await h.settle();
});

test('physics randomization is confirmed before every scheduled match, including rematches', async () => {
    const h = harness();
    h.controller.handleCommand(h.roster[0], '!comp start');
    await playMatches(h, 6);
    assert.equal(h.physicsCalls.length, 6);
    assert.deepEqual(h.physicsCalls.map(call => call.matchesStarted), [0, 1, 2, 3, 4, 5]);
    assert.ok(h.physicsCalls.every(call => call.command === '!r'));
});

test('late arrivals remain spectators throughout the competition', async () => {
    const h = harness();
    h.controller.handleCommand(h.roster[0], '!comp start');
    await h.settle();
    h.addPlayer({ id: 20, auth: 'spectator-auth' });
    await playMatches(h, 6);
    assert.ok(h.lineups.slice(1).every(lineup => lineup.find(player => player.id === 20)?.team === 0));
});

test('pause and resume works with larger rosters after restoring the current team arrangement', async () => {
    const h = harness({ playerCount: 8 });
    h.controller.handleCommand(h.roster[0], '!comp start');
    await h.settle();
    const restoredTeam = h.lineups[0].find(player => player.id === 2).team;
    h.changeTeam(2, 0);
    assert.match(h.announcements.at(-1), /Zawody wstrzymane/);
    h.stopMatch();
    await h.settle();
    assert.match(h.controller.handleCommand(h.roster[0], '!comp resume'), /Składy nie są przywrócone/);
    h.changeTeam(2, restoredTeam);
    assert.match(h.controller.handleCommand(h.roster[0], '!comp resume'), /Zawody wznowione/);
    await h.settle();
    assert.equal(h.lineups.length, 2);
});

test('participant reconnects are recognized by auth after the transient player ID changes', async () => {
    const h = harness({ playerCount: 6 });
    h.controller.handleCommand(h.roster[0], '!comp start');
    await h.settle();
    const oldTeam = h.lineups[0].find(player => player.id === 2).team;
    const oldParticipant = h.removePlayer(2);
    assert.match(h.announcements.at(-1), /uczestnik opuścił/);
    h.stopMatch();
    await h.settle();
    const reconnected = h.addPlayer({ id: 22, auth: String(oldParticipant.id) });
    assert.match(h.controller.handleCommand(h.roster[0], '!comp resume'), /Składy nie są przywrócone/);
    h.changeTeam(reconnected.id, oldTeam);
    assert.match(h.controller.handleCommand(h.roster[0], '!comp resume'), /Zawody wznowione/);
    await h.settle();
    assert.equal(h.lineups[1].find(player => player.id === 22).team > 0, true);
});

test('stale asynchronous preparation cannot start a match after stop', async () => {
    const h = harness();
    h.controller.handleCommand(h.roster[0], '!comp start');
    h.controller.handleCommand(h.roster[0], '!comp stop');
    await h.settle();
    assert.equal(h.lineups.length, 0);
    assert.equal(h.physicsCalls.length, 0);
});

test('serialized competition factory works without module closure dependencies', async () => {
    const factory = vm.runInNewContext(`(${createCompetition.toString()})`, { setTimeout });
    const h = harness({ factory });
    h.controller.handleCommand(h.roster[0], '!comp start');
    await playMatches(h, 6);
    assert.equal(new Set([0, 2, 4].map(index => arrangementKey(h.lineups[index]))).size, 3);
    assert.equal(h.lineups.length, 6);
});
