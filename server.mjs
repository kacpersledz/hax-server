import http from 'http';
import fs from 'fs';
import path from 'path';
import { start, stop, getRoomState, setStateUpdateCallback, getStatsTracker } from './haxball.mjs';
import { StatsDatabase } from './stats/index.mjs';

const PORT = process.env.PORT || 8080;
if (!process.env.USERNAME || !process.env.PASSWORD) {
    throw new Error('USERNAME and PASSWORD are required.');
}
let shuttingDown = false;

// Array to hold connected SSE clients
let clients = [];
let backupDb = null;

async function getBackupDatabase() {
    if (!backupDb) {
        backupDb = new StatsDatabase('./data/stats.db');
        backupDb.initialize();
    }
    return backupDb;
}

function sendJson(res, statusCode, data) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
}

function ensureRoomStopped(res, action) {
    const { status } = getRoomState();
    if (status !== 'stopped') {
        sendJson(res, 400, { message: `Cannot ${action} while room is ${status}. Please stop the room first.` });
        return false;
    }
    return true;
}

// Function to send the current state to all connected clients
function sendStateToAllClients() {
    const currentState = getRoomState();
    const data = `data: ${JSON.stringify(currentState)}\n\n`;
    clients.forEach(client => client.res.write(data));
}

// Register the callback in the haxball module
setStateUpdateCallback(sendStateToAllClients);

const server = http.createServer(async (req, res) => {
    if (shuttingDown) {
        res.writeHead(503);
        res.end('Server shutting down.');
        return;
    }
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // Unprotected route for joining the room
    if (pathname === '/join') {
        const { status, room_url } = getRoomState();
        if (status === 'running' && room_url) {
            res.writeHead(302, { 'Location': room_url });
            res.end();
        } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: "Room not available." }));
        }
        return;
    }

    // Simple Basic Authentication
    const { USERNAME, PASSWORD } = process.env;
    if (USERNAME && PASSWORD) {
        const authHeader = req.headers['authorization'];
        if (!authHeader || !authHeader.startsWith('Basic ')) {
            res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Restricted Area"' });
            res.end('Authentication required.');
            return;
        }

        const credentials = Buffer.from(authHeader.split(' ')[1], 'base64').toString();
        const [username, password] = credentials.split(':');

        if (username !== USERNAME || password !== PASSWORD) {
            res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Restricted Area"' });
            res.end('Invalid credentials.');
            return;
        }
    }

    // Standard headers for CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    // Pre-flight request
    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    if (pathname === '/') {
        fs.readFile('admin.html', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading admin.html');
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(data);
            }
        });
    } else if (pathname === '/backups') {
        fs.readFile('backups.html', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading backups.html');
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(data);
            }
        });
    } else if (pathname === '/merge-players' && req.method === 'GET') {
        fs.readFile('merge-players.html', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading merge-players.html');
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(data);
            }
        });
    } else if (pathname === '/danger-zone') {
        fs.readFile('danger-zone.html', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading danger-zone.html');
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end(data);
            }
        });
    } else if (pathname === '/events') {
        // SSE endpoint
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
        });

        const clientId = Date.now();
        const newClient = { id: clientId, res };
        clients.push(newClient);
        console.log(`Client ${clientId} connected`);

        // Immediately send the current state to the new client
        res.write(`data: ${JSON.stringify(getRoomState())}\n\n`);

        req.on('close', () => {
            clients = clients.filter(c => c.id !== clientId);
            console.log(`Client ${clientId} disconnected`);
        });
    } else if (pathname === '/start' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                const { token } = JSON.parse(body);
                if (shuttingDown) throw new Error('Server shutting down.');
                await start(token);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: "Room start initiated." }));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Failed to start room: ${error.message}` }));
            }
        });
    } else if (pathname === '/stop' && req.method === 'POST') {
        try {
            await stop();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: "Room stop initiated." }));
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: `Failed to stop room: ${error.message}` }));
        }
    } else if (pathname === '/clear-stats' && req.method === 'POST') {
        (async () => {
            try {
                if (!ensureRoomStopped(res, 'clear statistics')) return;
                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                await db.clearStats();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: "Statistics cleared successfully." }));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Failed to clear statistics: ${error.message}` }));
            }
        })();
    } else if (pathname === '/delete-test-players' && req.method === 'POST') {
        (async () => {
            try {
                if (!ensureRoomStopped(res, 'delete test players')) return;
                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const deletedCount = await db.deleteTestPlayers();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Deleted ${deletedCount} test player(s) and their statistics.` }));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Failed to delete test players: ${error.message}` }));
            }
        })();
    } else if (pathname === '/delete-player-stats' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                if (!ensureRoomStopped(res, 'delete player stats')) return;
                const { playerName } = JSON.parse(body);
                if (!playerName) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: "Player name is required." }));
                    return;
                }
                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const result = await db.deletePlayerStats(playerName);
                if (result === null) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: `Player "${playerName}" not found.` }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Deleted all statistics for player "${playerName}".` }));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Failed to delete player stats: ${error.message}` }));
            }
        });
    } else if (pathname === '/players' && req.method === 'GET') {
        (async () => {
            try {
                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const players = db.getAllPlayers();
                sendJson(res, 200, players);
            } catch (error) {
                sendJson(res, 500, { message: `Failed to list players: ${error.message}` });
            }
        })();
    } else if (pathname === '/merge-players' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                if (!ensureRoomStopped(res, 'merge players')) return;
                const { sourceAuth, targetAuth } = JSON.parse(body);
                if (!sourceAuth || !targetAuth) {
                    sendJson(res, 400, { message: "Source auth and target auth are required." });
                    return;
                }
                if (sourceAuth === targetAuth) {
                    sendJson(res, 400, { message: "Source auth and target auth must be different." });
                    return;
                }

                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const result = await db.mergePlayers(sourceAuth, targetAuth);
                sendJson(res, 200, {
                    message: `Merged player "${result.source.name}" into "${result.target.name}".`,
                    ...result
                });
            } catch (error) {
                sendJson(res, 500, { message: `Failed to merge players: ${error.message}` });
            }
        });
    } else if (pathname === '/list-backups' && req.method === 'GET') {
        (async () => {
            try {
                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const backups = db.listBackups();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(backups));
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Failed to list backups: ${error.message}` }));
            }
        })();
    } else if (pathname === '/create-backup' && req.method === 'POST') {
        (async () => {
            try {
                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const backupPath = await db.createBackup();
                const backupStats = fs.statSync(backupPath);
                sendJson(res, 200, {
                    success: true,
                    filename: path.basename(backupPath),
                    sizeBytes: backupStats.size,
                    createdAt: backupStats.birthtime
                });
            } catch (error) {
                sendJson(res, 500, { message: 'Failed to create backup.' });
                console.error('[HTTP] Failed to create backup:', error);
            }
        })();
    } else if (pathname === '/restore-backup' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                if (!ensureRoomStopped(res, 'restore backup')) return;

                const { filename } = JSON.parse(body);
                if (!filename) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: "Backup filename is required." }));
                    return;
                }

                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const result = await db.restoreBackup(filename);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: result.message, restoredFrom: result.restoredFrom }));
            } catch (error) {
                sendJson(res, 500, { message: error.publicMessage || 'Failed to restore backup.' });
                console.error('[HTTP] Failed to restore backup:', error);
            }
        });
    } else if (pathname === '/download-backup' && req.method === 'GET') {
        (async () => {
            try {
                const file = parsedUrl.searchParams.get('file');
                if (!file) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: "Backup filename is required." }));
                    return;
                }

                const statsTracker = getStatsTracker();
                const db = statsTracker?.db ?? await getBackupDatabase();
                const backups = db.listBackups();
                const backup = backups.find(b => b.filename === file);

                if (!backup) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ message: "Backup file not found." }));
                    return;
                }

                // Read and send the backup file
                const fileContent = fs.readFileSync(backup.filepath);
                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Content-Disposition': `attachment; filename="${file}"`,
                    'Content-Length': fileContent.length
                });
                res.end(fileContent);
            } catch (error) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: `Failed to download backup: ${error.message}` }));
            }
        })();
    } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
    }
});

server.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}/`);
    console.log(`SSE endpoint at http://localhost:${PORT}/events`);
});

async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    for (const client of clients) client.res.end();
    await stop('Server shutting down.');
    backupDb?.close();
    server.closeAllConnections();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        void shutdown().catch(error => {
            console.error('Shutdown failed:', error);
            process.exitCode = 1;
            server.closeAllConnections();
        });
    });
}
