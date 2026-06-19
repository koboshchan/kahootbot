import readline from 'readline';
import https from 'https';
import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
import { solveChallenge, reserveSession, agent } from './join';

// Setup debug logging for WS traffic if --debug flag is passed
const isDebugEnabled = process.argv.includes('--debug');
const debugLogPath = path.join(__dirname, 'ws_debug.log');
if (isDebugEnabled) {
    fs.writeFileSync(debugLogPath, ''); // Reset/clear log file on startup
    console.log(`[Debug] WebSocket logging is enabled. Saving to: ${debugLogPath}`);
}

function logWsMessage(direction: 'SEND' | 'RECV', message: string) {
    if (!isDebugEnabled) return;
    const timestamp = new Date().toISOString();
    fs.appendFileSync(debugLogPath, `[${timestamp}] [${direction}] ${message}\n`);
}

function sendWsMessage(payload: any[]) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        const raw = JSON.stringify(payload);
        logWsMessage('SEND', raw);
        ws.send(raw);
    }
}

// Interactive state
let answerMode: 'manual' | 'random' | 'uuid' = 'manual';
let cardAnswers: (number | null)[] = [];
let nextChoiceOverride: number | null = null;

let pin = '';
let nickname = '';
let ws: WebSocket | null = null;
let msgId = 1;
let clientId = '';
let lastAck = 0;
let lag = 0;
let offset = 0;

// Game state tracking
let currentQuestionIndex = -1;
let lastAnsweredQuestionIndex = -1;
let activeChoicesCount = 0;
let isQuestionActive = false;

// Command completer for Tab Completion
const completer = (line: string) => {
    const completions = ['answer_random', 'answer_uuid ', 'answer_next ', 'leave'];
    const hits = completions.filter((c) => c.startsWith(line.trim()));
    return [hits.length ? hits : completions, line];
};

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    completer: completer,
    prompt: '> '
});

// Helper to fetch Kahoot card metadata
function fetchCardAnswers(uuid: string): Promise<(number | null)[]> {
    return new Promise((resolve, reject) => {
        const url = `https://create.kahoot.it/rest/kahoots/${uuid}/card/?includeKahoot=true`;
        https.get(url, {
            agent: agent as any,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:154.0) Gecko/20100101 Firefox/154.0',
                'Accept': 'application/json'
            }
        }, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`Failed to fetch card metadata. HTTP Status: ${res.statusCode}`));
                return;
            }

            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    const questions = parsed.kahoot?.questions || [];
                    const answers = questions.map((q: any) => {
                        if (q.type === 'quiz' && q.choices) {
                            const correctIdx = q.choices.findIndex((c: any) => c.correct === true);
                            return correctIdx !== -1 ? correctIdx : null;
                        }
                        return null;
                    });
                    resolve(answers);
                } catch (err) {
                    reject(new Error(`Failed to parse card JSON: ${err}`));
                }
            });
        }).on('error', (err) => reject(err));
    });
}

// Answer submission function
function submitAnswer(qIndex: number, choiceIdx: number) {
    lastAnsweredQuestionIndex = qIndex;
    sendWsMessage([{
        id: String(msgId++),
        channel: '/service/controller',
        data: {
            gameid: pin,
            type: 'message',
            host: 'kahoot.it',
            id: 45,
            content: JSON.stringify({
                type: 'quiz',
                choice: choiceIdx,
                questionIndex: qIndex
            })
        },
        clientId,
        ext: {}
    }]);
    console.log(`\n[+] Submitted choice ${choiceIdx} for question ${qIndex}.`);
    rl.prompt();
}

// Command parser
function handleCommand(line: string) {
    const input = line.trim();
    const parts = input.split(/\s+/);
    const cmd = parts[0];
    const arg = parts[1];

    switch (cmd) {
        case 'answer_random':
            answerMode = 'random';
            console.log(`[Mode] Auto-answer mode set to: RANDOM`);
            break;
        case 'answer_uuid':
            if (!arg) {
                console.log('[-] Usage: answer_uuid <card-uuid>');
                break;
            }
            console.log(`[+] Fetching Kahoot metadata for UUID: ${arg}...`);
            fetchCardAnswers(arg)
                .then((answers) => {
                    cardAnswers = answers;
                    answerMode = 'uuid';
                    console.log(`[Mode] Loaded ${answers.filter(a => a !== null).length} answers. Auto-answer mode set to: UUID`);
                    rl.prompt();
                })
                .catch((err) => {
                    console.error(`[-] Error loading card: ${err.message}`);
                    rl.prompt();
                });
            return; // Fetch is async, so we return to avoid printing prompt twice
        case 'answer_next':
            if (!arg) {
                console.log('[-] Usage: answer_next <index>');
                break;
            }
            const idx = parseInt(arg, 10);
            if (isNaN(idx)) {
                console.log('[-] Invalid index (must be a number).');
                break;
            }
            if (isQuestionActive && lastAnsweredQuestionIndex < currentQuestionIndex) {
                console.log(`[+] Submitting choice ${idx} immediately for active question.`);
                submitAnswer(currentQuestionIndex, idx);
            } else {
                nextChoiceOverride = idx;
                console.log(`[+] Pre-selected choice ${idx} for the next question.`);
            }
            break;
        case 'leave':
            console.log('[+] Leaving game...');
            cleanupAndExit();
            break;
        case '':
            break;
        default:
            console.log(`[-] Unknown command: ${cmd}. Available commands: answer_random, answer_uuid {uuid}, answer_next {index}, leave`);
            break;
    }
    rl.prompt();
}

function cleanupAndExit() {
    if (ws) {
        ws.close();
    }
    rl.close();
    process.exit(0);
}

// Start WebSocket connection and cometd lifecycle
async function connectToGame() {
    try {
        console.log(`[+] Attempting to join session ${pin} as "${nickname}"...`);
        const reserve = await reserveSession(pin);
        console.log(`[+] Received session reservation.`);
        console.log(`[+] Solving cryptographic challenge...`);
        const decodedToken = solveChallenge(reserve.challenge, reserve.sessionToken);
        console.log(`[+] Resolved connection token: ${decodedToken}`);

        const wsUrl = `wss://kahoot.it/cometd/${pin}/${decodedToken}`;
        ws = new WebSocket(wsUrl, {
            origin: 'https://kahoot.it',
            agent: agent as any,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:154.0) Gecko/20100101 Firefox/154.0'
            }
        });

        ws.on('open', () => {
            console.log('[+] WebSocket connected. Handshaking...');
            sendWsMessage([{
                id: String(msgId++),
                version: '1.0',
                minimumVersion: '1.0',
                channel: '/meta/handshake',
                supportedConnectionTypes: ['websocket', 'long-polling', 'callback-polling'],
                advice: { timeout: 60000, interval: 0 },
                ext: { ack: true, timesync: { tc: Date.now(), l: 0, o: 0 } }
            }]);
        });

        ws.on('message', (data) => {
            const rawData = data.toString();
            logWsMessage('RECV', rawData);
            const msgs = JSON.parse(rawData);
            for (const msg of msgs) {
                // Update timesync and ack if sent by server on handshake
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
                        // Establish connect loop
                        sendWsMessage([{
                            id: String(msgId++),
                            channel: '/meta/connect',
                            connectionType: 'websocket',
                            advice: { timeout: 0 },
                            clientId,
                            ext: { ack: 0, timesync: { tc: Date.now(), l: lag, o: offset } }
                        }]);
                    } else {
                        console.error('[-] Handshake failed.');
                        cleanupAndExit();
                    }
                } else if (msg.channel === '/meta/connect') {
                    if (msg.successful) {
                        if (msg.id === '2') {
                            console.log(`[+] Connection active. Registering nickname "${nickname}"...`);
                            sendWsMessage([{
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
                            }]);
                        }

                        // Maintain the connect heartbeat loop immediately (no setTimeout delay)
                        sendWsMessage([{
                            id: String(msgId++),
                            channel: '/meta/connect',
                            connectionType: 'websocket',
                            clientId,
                            ext: { ack: lastAck, timesync: { tc: Date.now(), l: lag, o: offset } }
                        }]);
                    }
                } else if (msg.channel === '/service/controller' && msg.data?.type === 'loginResponse') {
                    if (msg.data.error) {
                        console.error(`[-] Join lobby failed: ${msg.data.description || msg.data.error}`);
                        cleanupAndExit();
                    } else {
                        console.log(`\n[+] Successfully joined game lobby!`);
                        console.log(`[+] Interactive console is now ready. Type tab-completed commands below.`);
                        rl.prompt();

                        // Subscribe to approved questions
                        sendWsMessage([{
                            id: String(msgId++),
                            channel: '/meta/subscribe',
                            subscription: `/audience-questions/approved/${pin}`,
                            clientId,
                            ext: { timesync: { tc: Date.now(), l: 0, o: 0 } }
                        }]);
                        // Send usingNamerator config
                        sendWsMessage([{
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
                        }]);
                    }
                } else if (msg.channel === '/service/player') {
                    handlePlayerMessage(msg);
                }
            }
        });

        ws.on('error', (err) => {
            console.error(`\n[-] WebSocket error: ${err.message}`);
            rl.prompt();
        });

        ws.on('close', () => {
            console.log('\n[+] WebSocket connection closed.');
            cleanupAndExit();
        });

    } catch (err: any) {
        console.error(`[-] Connection failed: ${err.message}`);
        cleanupAndExit();
    }
}

// Handle Kahoot player events
function handlePlayerMessage(msg: any) {
    if (!msg.data || !msg.data.content) return;

    try {
        const content = JSON.parse(msg.data.content);

        // Track results
        if (msg.data.id === 8) {
            console.log(`\n[Game] Question finished!`);
            console.log(`   Correct Choices: ${JSON.stringify(content.correctChoices)}`);
            console.log(`   Your choice: ${content.choice}`);
            console.log(`   Is Correct: ${content.isCorrect}`);
            console.log(`   Points Gained: ${content.points}`);
            console.log(`   Total Score: ${content.totalScore}`);
            console.log(`   Current Rank: ${content.rank}`);
            isQuestionActive = false;
            rl.prompt();
            return;
        }

        // Track game end
        if (msg.data.id === 13) {
            console.log(`\n[Game] Quiz Finished!`);
            console.log(`   Quiz Title: "${content.quizTitle}"`);
            console.log(`   Correct Answers: ${content.correctCount}`);
            console.log(`   Incorrect Answers: ${content.incorrectCount}`);
            console.log(`   Final Score: ${content.totalScore}`);
            console.log(`   Final Rank: ${content.rank}`);
            cleanupAndExit();
            return;
        }

        // Track question metadata (Get Ready / index tracking)
        if (content.questionIndex !== undefined) {
            currentQuestionIndex = content.questionIndex;
            activeChoicesCount = content.numberOfChoices || 0;
            isQuestionActive = false;
            console.log(`\n[Game] Question ${currentQuestionIndex} incoming. Get Ready! Choices count: ${activeChoicesCount}`);
            rl.prompt();
        }

        // Track question active / start
        if (content.type === 'quiz' && content.timeRemaining !== undefined && content.timeRemaining > 0) {
            const isGetReady = (content.getReadyTimeRemaining !== undefined && content.getReadyTimeRemaining > 0) ||
                               (content.getReadyTimeAvailable !== undefined && content.getReadyTimeAvailable > 0);
            if (!isQuestionActive && !isGetReady) {
                isQuestionActive = true;
                console.log(`\n[Game] Question ${currentQuestionIndex} is now ACTIVE! Time remaining: ${Math.round(content.timeRemaining / 1000)}s.`);
                
                // Determine auto-answer
                if (lastAnsweredQuestionIndex < currentQuestionIndex) {
                    let choiceToSubmit: number | null = null;

                    if (nextChoiceOverride !== null) {
                        choiceToSubmit = nextChoiceOverride;
                        console.log(`[Auto] Submitting pre-selected choice: ${choiceToSubmit}`);
                        nextChoiceOverride = null;
                    } else if (answerMode === 'uuid') {
                        const correctChoice = cardAnswers[currentQuestionIndex];
                        if (correctChoice !== undefined && correctChoice !== null) {
                            choiceToSubmit = correctChoice;
                            console.log(`[Auto] Submitting correct choice from Kahoot card answers: ${choiceToSubmit}`);
                        } else {
                            console.log(`[Warning] No correct answer mapped in Card for Question ${currentQuestionIndex}.`);
                        }
                    } else if (answerMode === 'random') {
                        const count = activeChoicesCount || content.numberOfChoices || 4;
                        choiceToSubmit = Math.floor(Math.random() * count);
                        console.log(`[Auto] Submitting random choice: ${choiceToSubmit}`);
                    }

                    if (choiceToSubmit !== null) {
                        submitAnswer(currentQuestionIndex, choiceToSubmit);
                    } else {
                        console.log(`[Action Required] Answer manually by typing: answer_next <index> (0 to ${activeChoicesCount - 1})`);
                        rl.prompt();
                    }
                }
            }
        }

    } catch (err) {
        // Suppress parsing errors on other messages
    }
}

// Start Prompt flow
rl.question('Enter Game PIN: ', (enteredPin) => {
    pin = enteredPin.trim();
    if (!pin) {
        console.error('[-] Game PIN cannot be empty.');
        process.exit(1);
    }

    rl.question('Enter Nickname: ', (enteredName) => {
        nickname = enteredName.trim();
        if (!nickname) {
            console.error('[-] Nickname cannot be empty.');
            process.exit(1);
        }

        // Establish connection
        connectToGame();

        // Listen for user commands
        rl.on('line', (line) => {
            handleCommand(line);
        });
    });
});
