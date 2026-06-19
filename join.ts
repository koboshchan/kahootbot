import https from 'https';
import WebSocket from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';

// Get proxy from standard environment variables
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
export const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
if (agent) {
    console.log(`[Proxy] Utilizing proxy: ${proxyUrl}`);
}

// Challenge Solver logic
// The challenge string format from body:
// decode.call(this, 'message'); function decode(message) { var offset = (offset_expression); ... }
export function solveChallenge(challengeScript: string, rawSessionToken: string): string {
    // 1. Extract the obfuscated message string
    const msgRegex = /decode\.call\(this,\s*'([^']+)'\)/;
    const msgMatch = challengeScript.match(msgRegex);
    if (!msgMatch) {
        throw new Error('Failed to find challenge message in script');
    }
    const message = msgMatch[1];

    // 2. Extract the offset expression and evaluate it safely (it's basic math operations/whitespace)
    // The expression starts after "var offset =" and ends at the semicolon.
    const offsetRegex = /var\s+offset\s*=\s*(.*?);/;
    const offsetMatch = challengeScript.match(offsetRegex);
    if (!offsetMatch) {
        throw new Error('Failed to find offset expression in script');
    }
    
    // Clean up extra whitespaces/tabs from the expression
    // Note: Kahoot scripts contain non-standard Unicode whitespaces (like \u2003)
    const expression = offsetMatch[1].replace(/[^\d+\-*()]/g, '');
    
    // Safely evaluate the basic arithmetic expression: digits, +, *, ()
    if (!/^[0-9+\-*()]+$/.test(expression)) {
        throw new Error(`Unsafe offset expression detected: ${expression}`);
    }
    
    // Evaluate the math expression
    const offset = Function(`return (${expression})`)();

    // 3. Decode message using the decoded logic
    // String.fromCharCode((((char.charCodeAt(0)*position)+ offset ) % 77) + 48)
    let decodedChallenge = '';
    for (let i = 0; i < message.length; i++) {
        const charCode = message.charCodeAt(i);
        const val = (((charCode * i) + offset) % 77) + 48;
        decodedChallenge += String.fromCharCode(val);
    }

    // 4. Decode base64 session token
    const sessionTokenBytes = Buffer.from(rawSessionToken, 'base64');

    // 5. XOR sessionTokenBytes with decodedChallenge bytes
    const combinedBytes = Buffer.alloc(sessionTokenBytes.length);
    for (let i = 0; i < sessionTokenBytes.length; i++) {
        const tokenChar = sessionTokenBytes[i];
        const challengeChar = decodedChallenge.charCodeAt(i % decodedChallenge.length);
        combinedBytes[i] = tokenChar ^ challengeChar;
    }

    return combinedBytes.toString('utf-8');
}

// HTTP helper to reserve session
export function reserveSession(pin: string): Promise<{ sessionToken: string; gameServer: string; liveGameId: string; challenge: string }> {
    return new Promise((resolve, reject) => {
        const url = `https://kahoot.it/reserve/session/${pin}/?${Date.now()}`;
        https.get(url, {
            agent: agent as any,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:154.0) Gecko/20100101 Firefox/154.0'
            }
        }, (res) => {
            const sessionToken = res.headers['x-kahoot-session-token'];
            const gameServer = (res.headers['x-kahoot-gameserver'] as string) || 'https://play.kahoot.it';
            
            if (!sessionToken || Array.isArray(sessionToken)) {
                reject(new Error(`Failed to get session token. HTTP Status: ${res.statusCode}`));
                return;
            }

            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const body = JSON.parse(data);
                    resolve({
                        sessionToken,
                        gameServer,
                        liveGameId: body.liveGameId,
                        challenge: body.challenge
                    });
                } catch (err) {
                    reject(new Error(`Failed to parse reserve response body: ${err}`));
                }
            });
        }).on('error', (err) => reject(err));
    });
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length < 2) {
        console.log('Usage: npx ts-node join.ts <game_pin> <nickname>');
        process.exit(1);
    }

    const pin = args[0];
    const nickname = args[1];

    console.log(`[+] Attempting to join session ${pin} as "${nickname}"...`);

    try {
        const reserve = await reserveSession(pin);
        console.log(`[+] Received session reservation.`);
        console.log(`[+] Solving cryptographic challenge...`);
        const decodedToken = solveChallenge(reserve.challenge, reserve.sessionToken);
        console.log(`[+] Successfully resolved connection token: ${decodedToken}`);

        // Extract host from gameServer URL (e.g. wss://kahoot.it/cometd/...)
        const wsUrl = `wss://kahoot.it/cometd/${pin}/${decodedToken}`;
        console.log(`[+] Connecting to CometD WebSocket: ${wsUrl}`);

        const ws = new WebSocket(wsUrl, {
            origin: 'https://kahoot.it',
            agent: agent as any,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:154.0) Gecko/20100101 Firefox/154.0'
            }
        });

        let msgId = 1;
        let clientId = '';
        let lastAck = 0;
        let lag = 0;
        let offset = 0;

        ws.on('open', () => {
            console.log('[+] WebSocket connected. Sending handshake...');
            // Step 1: Handshake
            ws.send(JSON.stringify([{
                id: String(msgId++),
                version: '1.0',
                minimumVersion: '1.0',
                channel: '/meta/handshake',
                supportedConnectionTypes: ['websocket', 'long-polling', 'callback-polling'],
                advice: { timeout: 60000, interval: 0 },
                ext: { ack: true, timesync: { tc: Date.now(), l: 0, o: 0 } }
            }]));
        });

        ws.on('message', (data) => {
            const raw = data.toString();
            const msgs = JSON.parse(raw);
            for (const msg of msgs) {
                console.log(`[Recv] Channel: ${msg.channel}, Successful: ${msg.successful}, Type: ${msg.data?.type || 'meta'}`);

                // Update timesync if server sent values on handshake
                if (msg.channel === '/meta/handshake' && msg.ext?.timesync) {
                    const tcRecv = Date.now();
                    const rxt = tcRecv - msg.ext.timesync.tc;
                    const p = msg.ext.timesync.p || 0;
                    lag = Math.round((rxt - p) / 2);
                    offset = Math.round(msg.ext.timesync.ts - msg.ext.timesync.tc - lag);
                }
                if (msg.ext?.ack !== undefined) {
                    lastAck = msg.ext.ack;
                }

                if (msg.channel === '/meta/handshake') {
                    if (msg.successful) {
                        clientId = msg.clientId;
                        console.log(`[+] Handshake successful. Client ID: ${clientId}`);
                        // Step 2: Establish connection loop
                        ws.send(JSON.stringify([{
                            id: String(msgId++),
                            channel: '/meta/connect',
                            connectionType: 'websocket',
                            advice: { timeout: 0 },
                            clientId,
                            ext: { ack: 0, timesync: { tc: Date.now(), l: lag, o: offset } }
                        }]));
                    } else {
                        console.error('[-] Handshake failed.');
                        ws.close();
                    }
                } else if (msg.channel === '/meta/connect') {
                    if (msg.successful) {
                        // Immediately register/login the user once connection is active
                        // (Only need to do login block once)
                        if (msg.id === '2') {
                            console.log(`[+] Connection loop established. Logging in as "${nickname}"...`);
                            ws.send(JSON.stringify([{
                                id: String(msgId++),
                                channel: '/service/controller',
                                data: {
                                    type: 'login',
                                    gameid: pin,
                                    host: 'kahoot.it',
                                    name: nickname,
                                    content: '{}'
                                },
                                clientId,
                                ext: {}
                            }]));
                        }

                        // Maintain the connect heartbeat loop immediately (no setTimeout delay)
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify([{
                                id: String(msgId++),
                                channel: '/meta/connect',
                                connectionType: 'websocket',
                                clientId,
                                ext: { ack: lastAck, timesync: { tc: Date.now(), l: lag, o: offset } }
                            }]));
                        }
                    }
                } else if (msg.channel === '/service/controller') {
                    if (msg.data?.type === 'loginResponse') {
                        if (msg.data.error) {
                            console.error(`[-] Login failed: ${msg.data.description || msg.data.error}`);
                            ws.close();
                        } else {
                            console.log(`[+] Successfully joined lobby!`);
                            // Subscribe to approved questions
                            ws.send(JSON.stringify([{
                                id: String(msgId++),
                                channel: '/meta/subscribe',
                                subscription: `/audience-questions/approved/${pin}`,
                                clientId,
                                ext: { timesync: { tc: Date.now(), l: 0, o: 0 } }
                            }]));
                            // Notify about configuration
                            ws.send(JSON.stringify([{
                                id: String(msgId++),
                                channel: '/service/controller',
                                data: {
                                    gameid: pin,
                                    type: 'message',
                                    host: 'kahoot.it',
                                    id: 16,
                                    content: '{"usingNamerator":false}'
                                },
                                clientId,
                                ext: {}
                            }]));
                        }
                    }
                }
            }
        });

        ws.on('error', (err) => {
            console.error(`[-] WebSocket error:`, err);
        });

        ws.on('close', () => {
            console.log('[+] WebSocket connection closed.');
            process.exit(0);
        });

    } catch (err: any) {
        console.error(`[-] Execution failed: ${err.message}`);
        process.exit(1);
    }
}

// Execute main only if run directly via ts-node
if (require.main === module) {
    main();
}
