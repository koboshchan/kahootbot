import { Telegraf, Markup } from 'telegraf';
import { HttpsProxyAgent } from 'https-proxy-agent';
import https from 'https';
import WebSocket from 'ws';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

dotenv.config();

const DATA_DIR = path.join(process.cwd(), 'data');

interface UserConfig {
    delayMin: number;
    delayMax: number;
    correctPercentage: number;
    botDelayMin: number;
    botDelayMax: number;
    botCorrectPercentage: number;
}

function getUserConfigPath(userId: number): string {
    return path.join(DATA_DIR, `${userId}.json`);
}

function loadUserConfig(userId: number): UserConfig {
    const configPath = getUserConfigPath(userId);
    const defaultConfig: UserConfig = {
        delayMin: 0,
        delayMax: 0,
        correctPercentage: 100,
        botDelayMin: 0,
        botDelayMax: 0,
        botCorrectPercentage: 100
    };
    
    try {
        if (fs.existsSync(configPath)) {
            const raw = fs.readFileSync(configPath, 'utf8');
            const parsed = JSON.parse(raw);
            return {
                ...defaultConfig,
                ...parsed
            };
        }
    } catch (e) {
        // Suppress logs
    }
    return defaultConfig;
}

function saveUserConfig(userId: number, config: UserConfig) {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(getUserConfigPath(userId), JSON.stringify(config, null, 2), 'utf8');
    } catch (e) {
        console.error(`[Config] Failed to save config for user ${userId}:`, e);
    }
}

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
    console.error('[-] TELEGRAM_BOT_TOKEN is not set in environment or .env file');
    process.exit(1);
}

// Setup System Proxy for requests
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
if (agent) {
    console.log(`[Proxy] Using proxy for outbound network requests: ${proxyUrl}`);
}

const bot = new Telegraf(token, {
    telegram: {
        agent: agent as any
    }
});

// Wizard / Connection State per Telegram Chat ID
interface ChatState {
    step: 'idle' | 'awaiting_pin' | 'awaiting_nickname';
    pin?: string;
    nickname?: string;
    ws?: WebSocket;
    msgId: number;
    clientId: string;
    lastAck: number;
    lag: number;
    offset: number;
    
    // Autopilot configs
    answerMode: 'manual' | 'random' | 'uuid';
    cardAnswers: (number | null)[];
    activeAnswerTimeout?: NodeJS.Timeout;
    
    // Game state tracking
    currentQuestionIndex: number;
    lastAnsweredQuestionIndex: number;
    activeChoicesCount: number;
    isQuestionActive: boolean;

    // Added Bots
    bots?: { ws: WebSocket; close: () => void }[];

    // Wizard / config input state
    awaitingInput?: 'config_delay' | 'config_percent' | 'bot_delay' | 'bot_percent';
}

const states = new Map<number, ChatState>();

function getOrCreateState(chatId: number): ChatState {
    let state = states.get(chatId);
    if (!state) {
        state = {
            step: 'idle',
            msgId: 1,
            clientId: '',
            lastAck: 0,
            lag: 0,
            offset: 0,
            answerMode: 'manual',
            cardAnswers: [],
            currentQuestionIndex: -1,
            lastAnsweredQuestionIndex: -1,
            activeChoicesCount: 0,
            isQuestionActive: false
        };
        states.set(chatId, state);
    }
    return state;
}

// Challenge Solver logic
function solveChallenge(challengeScript: string, rawSessionToken: string): string {
    const msgRegex = /decode\.call\(this,\s*'([^']+)'\)/;
    const msgMatch = challengeScript.match(msgRegex);
    if (!msgMatch) {
        throw new Error('Failed to find challenge message in script');
    }
    const message = msgMatch[1];

    const offsetRegex = /var\s+offset\s*=\s*(.*?);/;
    const offsetMatch = challengeScript.match(offsetRegex);
    if (!offsetMatch) {
        throw new Error('Failed to find offset expression in script');
    }
    
    const expression = offsetMatch[1].replace(/[^\d+\-*()]/g, '');
    if (!/^[0-9+\-*()]+$/.test(expression)) {
        throw new Error(`Unsafe offset expression detected: ${expression}`);
    }
    const offset = Function(`return (${expression})`)();

    let decodedChallenge = '';
    for (let i = 0; i < message.length; i++) {
        const charCode = message.charCodeAt(i);
        const val = (((charCode * i) + offset) % 77) + 48;
        decodedChallenge += String.fromCharCode(val);
    }

    const sessionTokenBytes = Buffer.from(rawSessionToken, 'base64');
    const combinedBytes = Buffer.alloc(sessionTokenBytes.length);
    for (let i = 0; i < sessionTokenBytes.length; i++) {
        const tokenChar = sessionTokenBytes[i];
        const challengeChar = decodedChallenge.charCodeAt(i % decodedChallenge.length);
        combinedBytes[i] = tokenChar ^ challengeChar;
    }

    return combinedBytes.toString('utf-8');
}

// HTTP helper to reserve session
function reserveSession(pin: string): Promise<{ sessionToken: string; gameServer: string; liveGameId: string; challenge: string }> {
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

// Submit answer payload
function submitAnswer(chatId: number, qIndex: number, choiceIdx: number) {
    const state = states.get(chatId);
    if (!state || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;

    state.lastAnsweredQuestionIndex = qIndex;
    sendWsMessage(chatId, [{
        id: String(state.msgId++),
        channel: '/service/controller',
        data: {
            gameid: state.pin,
            type: 'message',
            host: 'kahoot.it',
            id: 45,
            content: JSON.stringify({
                type: 'quiz',
                choice: choiceIdx,
                questionIndex: qIndex
            })
        },
        clientId: state.clientId,
        ext: {}
    }]);
    
    console.log(`[Chat ${chatId}] Submitted choice ${choiceIdx} for question ${qIndex}.`);
}

// Send helper
function sendWsMessage(chatId: number, payload: any[]) {
    const state = states.get(chatId);
    if (state && state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify(payload));
    }
}

// CometD WS Connection
async function connectToGame(chatId: number, ctx: any) {
    const state = getOrCreateState(chatId);
    try {
        const reserve = await reserveSession(state.pin!);
        const decodedToken = solveChallenge(reserve.challenge, reserve.sessionToken);

        const wsUrl = `wss://kahoot.it/cometd/${state.pin}/${decodedToken}`;
        state.ws = new WebSocket(wsUrl, {
            origin: 'https://kahoot.it',
            agent: agent as any,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:154.0) Gecko/20100101 Firefox/154.0'
            }
        });

        state.ws.on('open', () => {
            console.log(`[Chat ${chatId}] WS connection opened. Handshaking...`);
            sendWsMessage(chatId, [{
                id: String(state.msgId++),
                version: '1.0',
                minimumVersion: '1.0',
                channel: '/meta/handshake',
                supportedConnectionTypes: ['websocket', 'long-polling', 'callback-polling'],
                advice: { timeout: 60000, interval: 0 },
                ext: { ack: true, timesync: { tc: Date.now(), l: 0, o: 0 } }
            }]);
        });

        state.ws.on('message', (data) => {
            const msgs = JSON.parse(data.toString());
            for (const msg of msgs) {
                // Update timesync & ack on handshake
                if (msg.channel === '/meta/handshake' && msg.ext?.timesync) {
                    const tcRecv = Date.now();
                    const rxt = tcRecv - msg.ext.timesync.tc;
                    const p = msg.ext.timesync.p || 0;
                    state.lag = Math.round((rxt - p) / 2);
                    state.offset = Math.round(msg.ext.timesync.ts - msg.ext.timesync.tc - state.lag);
                }
                if (msg.ext?.ack !== undefined) {
                    state.lastAck = msg.ext.ack;
                }

                if (msg.channel === '/meta/handshake') {
                    if (msg.successful) {
                        state.clientId = msg.clientId;
                        sendWsMessage(chatId, [{
                            id: String(state.msgId++),
                            channel: '/meta/connect',
                            connectionType: 'websocket',
                            advice: { timeout: 0 },
                            clientId: state.clientId,
                            ext: { ack: 0, timesync: { tc: Date.now(), l: state.lag, o: state.offset } }
                        }]);
                    } else {
                        ctx.reply('[-] Handshake failed. Connection closed.');
                        cleanupAndExit(chatId);
                    }
                } else if (msg.channel === '/meta/connect') {
                    if (msg.successful) {
                        if (msg.id === '2') {
                            ctx.reply(`[+] Connection active. Registering nickname "${state.nickname}"...`);
                            sendWsMessage(chatId, [{
                                id: String(state.msgId++),
                                channel: '/service/controller',
                                data: {
                                    type: 'login',
                                    gameid: state.pin,
                                    host: 'kahoot.it',
                                    name: state.nickname,
                                    content: '{}'
                                },
                                clientId: state.clientId,
                                ext: {}
                            }]);
                        }

                        // Maintain connect heartbeat
                        sendWsMessage(chatId, [{
                            id: String(state.msgId++),
                            channel: '/meta/connect',
                            connectionType: 'websocket',
                            clientId: state.clientId,
                            ext: { ack: state.lastAck, timesync: { tc: Date.now(), l: state.lag, o: state.offset } }
                        }]);
                    }
                } else if (msg.channel === '/service/controller' && msg.data?.type === 'loginResponse') {
                    if (msg.data.error) {
                        ctx.reply(`❌ Join failed: ${msg.data.description || msg.data.error}`);
                        cleanupAndExit(chatId);
                    } else {
                        ctx.reply(`🎉 Successfully joined lobby! Auto-answering set to: ${state.answerMode.toUpperCase()}`);
                        
                        // Subscribe to questions
                        sendWsMessage(chatId, [{
                            id: String(state.msgId++),
                            channel: '/meta/subscribe',
                            subscription: `/audience-questions/approved/${state.pin}`,
                            clientId: state.clientId,
                            ext: { timesync: { tc: Date.now(), l: 0, o: 0 } }
                        }]);
                        
                        // Send namerator config
                        sendWsMessage(chatId, [{
                            id: String(state.msgId++),
                            channel: '/service/controller',
                            data: {
                                gameid: state.pin,
                                type: 'message',
                                host: 'kahoot.it',
                                id: 16,
                                content: '{"usingNamerator":false}'
                            },
                            clientId: state.clientId,
                            ext: {}
                        }]);
                    }
                } else if (msg.channel === '/service/player') {
                    handlePlayerMessage(chatId, ctx, msg);
                }
            }
        });

        state.ws.on('error', (err) => {
            ctx.reply(`❌ WebSocket error: ${err.message}`);
        });

        state.ws.on('close', () => {
            ctx.reply('🔌 Connection closed.');
            cleanupAndExit(chatId);
        });

    } catch (err: any) {
        ctx.reply(`❌ Connection failed: ${err.message}`);
        cleanupAndExit(chatId);
    }
}

// Handle player events and notify Telegram chat
function handlePlayerMessage(chatId: number, ctx: any, msg: any) {
    if (!msg.data || !msg.data.content) return;
    const state = getOrCreateState(chatId);

    try {
        const content = JSON.parse(msg.data.content);

        // Result updates
        if (msg.data.id === 8) {
            const lines = [
                `🔔 *Question Finished!*`,
                `• Correct Choice(s): \`${JSON.stringify(content.correctChoices)}\``,
                `• Your Choice: \`${content.choice !== null ? content.choice : 'None'}\``,
                `• Verdict: ${content.isCorrect ? '✅ *Correct!*' : '❌ *Incorrect*'}`,
                `• Points Gained: \`${content.points}\``,
                `• Total Score: \`${content.totalScore}\``,
                `• Current Rank: \`${content.rank}\``
            ];
            ctx.replyWithMarkdown(lines.join('\n'));
            state.isQuestionActive = false;
            return;
        }

        // Quiz ended
        if (msg.data.id === 13) {
            const lines = [
                `🏆 *Game Finished!*`,
                `• Quiz Title: *"${content.quizTitle}"*`,
                `• Correct Answers: \`${content.correctCount}\``,
                `• Incorrect Answers: \`${content.incorrectCount}\``,
                `• Final Score: \`${content.totalScore}\``,
                `• Final Rank: \`${content.rank}\``
            ];
            ctx.replyWithMarkdown(lines.join('\n'));
            cleanupAndExit(chatId);
            return;
        }

        // Track question metadata (Get Ready / index tracking)
        if (content.questionIndex !== undefined) {
            state.currentQuestionIndex = content.questionIndex;
            state.activeChoicesCount = content.numberOfChoices || 0;
            state.isQuestionActive = false;
            
            // Clear any outstanding timeouts from previous questions
            if (state.activeAnswerTimeout) {
                clearTimeout(state.activeAnswerTimeout);
                state.activeAnswerTimeout = undefined;
            }
            
            const isSlide = content.gameBlockType === 'content';
            const phaseMsg = isSlide 
                ? `📽️ *Slideshow incoming* (Block #${state.currentQuestionIndex})\nNo action needed.`
                : `📋 *Get Ready for Question ${state.currentQuestionIndex}!* (Choices: ${state.activeChoicesCount})`;
            
            ctx.replyWithMarkdown(phaseMsg);
        }

        // Question starts / becomes active
        if (content.type === 'quiz' && content.timeRemaining !== undefined && content.timeRemaining > 0) {
            const isGetReady = (content.getReadyTimeRemaining !== undefined && content.getReadyTimeRemaining > 0) ||
                               (content.getReadyTimeAvailable !== undefined && content.getReadyTimeAvailable > 0);
            
            if (!state.isQuestionActive && !isGetReady) {
                state.isQuestionActive = true;
                
                const heading = `⚡ *Question ${state.currentQuestionIndex} is ACTIVE!* Time limit: ${Math.round(content.timeRemaining / 1000)}s.`;
                
                // Check Autopilot Answering
                if (state.lastAnsweredQuestionIndex < state.currentQuestionIndex) {
                    let choiceToSubmit: number | null = null;
                    let targetDelay = 0;

                    const userId = ctx.from?.id;
                    const config = userId ? loadUserConfig(userId) : { delayMin: 0, delayMax: 0, correctPercentage: 100 };

                    if (state.answerMode === 'uuid') {
                        const correctChoice = state.cardAnswers[state.currentQuestionIndex];
                        if (correctChoice !== undefined && correctChoice !== null) {
                            choiceToSubmit = correctChoice;
                            
                            // Determine correctness
                            const isCorrect = (Math.random() * 100) < config.correctPercentage;
                            if (!isCorrect) {
                                // Find an incorrect choice (any choice index between 0 and choicesCount - 1 except correctChoice)
                                const choicesCount = state.activeChoicesCount || 4;
                                const incorrectChoices: number[] = [];
                                for (let i = 0; i < choicesCount; i++) {
                                    if (i !== correctChoice) {
                                        incorrectChoices.push(i);
                                    }
                                }
                                if (incorrectChoices.length > 0) {
                                    choiceToSubmit = incorrectChoices[Math.floor(Math.random() * incorrectChoices.length)];
                                    ctx.reply(`🤖 Autopilot: Decided to submit an INCORRECT choice (accuracy config).`);
                                }
                            }
                            
                            // Calculate delay
                            targetDelay = config.delayMin === config.delayMax 
                                ? config.delayMin 
                                : Math.floor(Math.random() * (config.delayMax - config.delayMin + 1)) + config.delayMin;
                        } else {
                            ctx.reply(`⚠️ No answer mapped in Card for Question ${state.currentQuestionIndex}.`);
                        }
                    } else if (state.answerMode === 'random') {
                        const count = state.activeChoicesCount || content.numberOfChoices || 4;
                        choiceToSubmit = Math.floor(Math.random() * count);
                        
                        targetDelay = config.delayMin === config.delayMax 
                            ? config.delayMin 
                            : Math.floor(Math.random() * (config.delayMax - config.delayMin + 1)) + config.delayMin;
                    }

                    if (choiceToSubmit !== null) {
                        if (state.activeAnswerTimeout) {
                            clearTimeout(state.activeAnswerTimeout);
                        }

                        if (targetDelay > 0) {
                            ctx.reply(`🤖 Autopilot: Submitting choice \`${choiceToSubmit}\` in ${targetDelay}ms...`);
                            state.activeAnswerTimeout = setTimeout(() => {
                                submitAnswer(chatId, state.currentQuestionIndex, choiceToSubmit!);
                            }, targetDelay);
                        } else {
                            ctx.reply(`🤖 Autopilot: Submitting choice \`${choiceToSubmit}\` instantly.`);
                            submitAnswer(chatId, state.currentQuestionIndex, choiceToSubmit);
                        }
                    } else {
                        // Manual Answering keyboard rendering
                        const keyboard = Markup.inlineKeyboard([
                            [Markup.button.callback('0', 'answer_0'), Markup.button.callback('1', 'answer_1')],
                            [Markup.button.callback('2', 'answer_2'), Markup.button.callback('3', 'answer_3')]
                        ]);
                        ctx.replyWithMarkdown(heading + `\n\nSelect your answer choice below:`, keyboard);
                    }
                }
            }
        }

    } catch (err) {
        // Suppress parsing errors on other messages
    }
}

function cleanupAndExit(chatId: number) {
    const state = states.get(chatId);
    if (state) {
        if (state.ws) {
            try { state.ws.close(); } catch (e) {}
        }
        if (state.activeAnswerTimeout) {
            clearTimeout(state.activeAnswerTimeout);
        }
        if (state.bots) {
            for (const b of state.bots) {
                b.close();
            }
        }
        states.delete(chatId);
    }
}

function generateBotNickname(baseName: string): string {
    const suffixLen = 15 - baseName.length;
    const hash = crypto.createHash('sha256').update(Math.random().toString() + Date.now().toString()).digest('hex');
    return baseName + hash.substring(0, suffixLen);
}

async function spawnKahootBot(chatId: number, pin: string, nickname: string, userId: number) {
    let ws: WebSocket | undefined;
    let msgId = 1;
    let clientId = '';
    let lag = 0;
    let offset = 0;
    let lastAck = 0;
    let activeAnswerTimeout: NodeJS.Timeout | undefined;
    let currentQuestionIndex = -1;
    let lastAnsweredQuestionIndex = -1;

    const config = loadUserConfig(userId);

    function send(payload: any[]) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(payload));
        }
    }

    try {
        const reserve = await reserveSession(pin);
        const decodedToken = solveChallenge(reserve.challenge, reserve.sessionToken);

        const wsUrl = `wss://kahoot.it/cometd/${pin}/${decodedToken}`;
        ws = new WebSocket(wsUrl, {
            origin: 'https://kahoot.it',
            agent: agent as any,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:154.0) Gecko/20100101 Firefox/154.0'
            }
        });

        // Add to active bots list so they can be cleaned up
        const chatState = states.get(chatId);
        if (chatState) {
            if (!chatState.bots) {
                chatState.bots = [];
            }
            chatState.bots.push({
                ws,
                close: () => {
                    if (ws) {
                        try { ws.close(); } catch (e) {}
                    }
                    if (activeAnswerTimeout) clearTimeout(activeAnswerTimeout);
                }
            });
        }

        ws.on('open', () => {
            send([{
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
            try {
                const msgs = JSON.parse(data.toString());
                for (const msg of msgs) {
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
                            send([{
                                id: String(msgId++),
                                channel: '/meta/connect',
                                connectionType: 'websocket',
                                advice: { timeout: 0 },
                                clientId: clientId,
                                ext: { ack: 0, timesync: { tc: Date.now(), l: lag, o: offset } }
                            }]);
                        }
                    } else if (msg.channel === '/meta/connect') {
                        if (msg.successful) {
                            if (msg.id === '2') {
                                send([{
                                    id: String(msgId++),
                                    channel: '/service/controller',
                                    data: {
                                        type: 'login',
                                        gameid: pin,
                                        host: 'kahoot.it',
                                        name: nickname,
                                        content: '{}'
                                    },
                                    clientId: clientId,
                                    ext: {}
                                }]);
                            }
                            send([{
                                id: String(msgId++),
                                channel: '/meta/connect',
                                connectionType: 'websocket',
                                clientId: clientId,
                                ext: { ack: lastAck, timesync: { tc: Date.now(), l: lag, o: offset } }
                            }]);
                        }
                    } else if (msg.channel === '/service/controller' && msg.data?.type === 'loginResponse') {
                        if (!msg.data.error) {
                            send([{
                                id: String(msgId++),
                                channel: '/meta/subscribe',
                                subscription: `/audience-questions/approved/${pin}`,
                                clientId: clientId,
                                ext: { timesync: { tc: Date.now(), l: 0, o: 0 } }
                            }]);
                            send([{
                                id: String(msgId++),
                                channel: '/service/controller',
                                data: {
                                    gameid: pin,
                                    type: 'message',
                                    host: 'kahoot.it',
                                    id: 16,
                                    content: '{"usingNamerator":false}'
                                },
                                clientId: clientId,
                                ext: {}
                            }]);
                        }
                    } else if (msg.channel === '/service/player') {
                        if (!msg.data || !msg.data.content) continue;
                        const content = JSON.parse(msg.data.content);

                        if (msg.data.id === 8) {
                            if (activeAnswerTimeout) {
                                clearTimeout(activeAnswerTimeout);
                                activeAnswerTimeout = undefined;
                            }
                        }

                        if (content.questionIndex !== undefined) {
                            currentQuestionIndex = content.questionIndex;
                            if (activeAnswerTimeout) {
                                clearTimeout(activeAnswerTimeout);
                                activeAnswerTimeout = undefined;
                            }
                        }

                        if (content.type === 'quiz' && content.timeRemaining !== undefined && content.timeRemaining > 0) {
                            const isGetReady = (content.getReadyTimeRemaining !== undefined && content.getReadyTimeRemaining > 0) ||
                                               (content.getReadyTimeAvailable !== undefined && content.getReadyTimeAvailable > 0);
                            if (!isGetReady && lastAnsweredQuestionIndex < currentQuestionIndex) {
                                const mainState = states.get(chatId);
                                let correctChoice: number | null = null;
                                if (mainState && mainState.cardAnswers && mainState.cardAnswers[currentQuestionIndex] !== undefined && mainState.cardAnswers[currentQuestionIndex] !== null) {
                                    correctChoice = mainState.cardAnswers[currentQuestionIndex];
                                }

                                let choiceToSubmit: number | null = null;
                                const choicesCount = content.numberOfChoices || 4;

                                if (correctChoice !== null) {
                                    const isCorrect = (Math.random() * 100) < config.botCorrectPercentage;
                                    if (isCorrect) {
                                        choiceToSubmit = correctChoice;
                                    } else {
                                        const incorrectChoices: number[] = [];
                                        for (let i = 0; i < choicesCount; i++) {
                                            if (i !== correctChoice) {
                                                incorrectChoices.push(i);
                                            }
                                        }
                                        if (incorrectChoices.length > 0) {
                                            choiceToSubmit = incorrectChoices[Math.floor(Math.random() * incorrectChoices.length)];
                                        } else {
                                            choiceToSubmit = correctChoice;
                                        }
                                    }
                                } else {
                                    choiceToSubmit = Math.floor(Math.random() * choicesCount);
                                }

                                if (choiceToSubmit !== null) {
                                    const targetDelay = config.botDelayMin === config.botDelayMax
                                        ? config.botDelayMin
                                        : Math.floor(Math.random() * (config.botDelayMax - config.botDelayMin + 1)) + config.botDelayMin;

                                    lastAnsweredQuestionIndex = currentQuestionIndex;

                                    if (targetDelay > 0) {
                                        activeAnswerTimeout = setTimeout(() => {
                                            submitBotAnswer(ws!, msgId++, pin, clientId, currentQuestionIndex, choiceToSubmit!);
                                        }, targetDelay);
                                    } else {
                                        submitBotAnswer(ws!, msgId++, pin, clientId, currentQuestionIndex, choiceToSubmit);
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (e) {
                // Ignore
            }
        });

        ws.on('error', () => {});
        ws.on('close', () => {
            const chatState = states.get(chatId);
            if (chatState && chatState.bots) {
                chatState.bots = chatState.bots.filter(b => b.ws !== ws);
            }
        });
    } catch (err) {
        // Ignore
    }
}

function submitBotAnswer(ws: WebSocket, msgId: number, pin: string, clientId: string, qIndex: number, choiceIdx: number) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify([{
        id: String(msgId),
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
        clientId: clientId,
        ext: {}
    }]));
}

// Telegram command handlers
bot.command('start', (ctx) => {
    const chatId = ctx.chat.id;
    cleanupAndExit(chatId);

    const state = getOrCreateState(chatId);
    state.step = 'awaiting_pin';
    ctx.reply('Welcome to the Kahoot Telegram Bot! 🚀\n\nPlease enter the Game PIN:');
});

bot.command('answerrandom', (ctx) => {
    const chatId = ctx.chat.id;
    const state = states.get(chatId);
    if (!state || !state.ws) {
        ctx.reply('[-] No active game lobby in this chat. Start a game first with /start.');
        return;
    }
    state.answerMode = 'random';
    ctx.reply('🤖 Autopilot set to: RANDOM (will submit random choices).');
});

bot.command('answeruuid', (ctx) => {
    const chatId = ctx.chat.id;
    const state = states.get(chatId);
    if (!state || !state.ws) {
        ctx.reply('[-] No active game lobby in this chat. Start a game first with /start.');
        return;
    }

    const args = ctx.message.text.split(/\s+/);
    const uuid = args[1];
    if (!uuid) {
        ctx.reply('[-] Usage: /answeruuid <card-uuid>');
        return;
    }

    ctx.reply(`[+] Fetching Kahoot metadata for UUID: ${uuid}...`);
    fetchCardAnswers(uuid)
        .then((answers) => {
            state.cardAnswers = answers;
            state.answerMode = 'uuid';
            ctx.reply(`✅ Loaded ${answers.filter(a => a !== null).length} answers. Autopilot set to: UUID`);
        })
        .catch((err) => {
            ctx.reply(`❌ Error loading card: ${err.message}`);
        });
});

bot.command('leave', (ctx) => {
    const chatId = ctx.chat.id;
    const state = states.get(chatId);
    if (!state || !state.ws) {
        ctx.reply('[-] No active game to leave.');
        return;
    }
    ctx.reply('[+] Disconnecting from the game lobby...');
    cleanupAndExit(chatId);
});

bot.command('config', (ctx) => {
    const userId = ctx.from?.id;
    if (!userId) return;

    const config = loadUserConfig(userId);
    const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('Answer Delay', 'config_delay_btn'), Markup.button.callback('Correct Percent', 'config_percent_btn')]
    ]);

    ctx.replyWithMarkdown(`⚙️ *Player Autopilot Configuration*
• Delay: \`${config.delayMin === config.delayMax ? config.delayMin + 'ms' : config.delayMin + '-' + config.delayMax + 'ms'}\`
• Accuracy: \`${config.correctPercentage}%\`

Select a setting to modify:`, keyboard);
});

bot.command('botconfig', (ctx) => {
    const userId = ctx.from?.id;
    if (!userId) return;

    const config = loadUserConfig(userId);
    const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('Bot Answer Delay', 'bot_delay_btn'), Markup.button.callback('Bot Correct Percent', 'bot_percent_btn')]
    ]);

    ctx.replyWithMarkdown(`🤖 *Kahoot Bots Configuration*
• Bot Delay: \`${config.botDelayMin === config.botDelayMax ? config.botDelayMin + 'ms' : config.botDelayMin + '-' + config.botDelayMax + 'ms'}\`
• Bot Accuracy: \`${config.botCorrectPercentage}%\`

Select a setting to modify:`, keyboard);
});

bot.command('addbot', async (ctx) => {
    const chatId = ctx.chat.id;
    const userId = ctx.from?.id;
    if (!userId) return;

    const state = states.get(chatId);
    if (!state || !state.pin) {
        ctx.reply('[-] No active game lobby in this chat. Start a game first with /start.');
        return;
    }

    const args = ctx.message.text.split(/\s+/);
    const nameArg = args[1];
    const numberArgStr = args[2];

    if (!nameArg || !numberArgStr) {
        ctx.reply('[-] Usage: /addbot <name> <number_of_bots>');
        return;
    }

    const numberArg = parseInt(numberArgStr, 10);
    if (isNaN(numberArg) || numberArg <= 0) {
        ctx.reply('[-] Invalid number of bots. Must be a positive integer.');
        return;
    }

    if (nameArg.length > 10) {
        ctx.reply('[-] Base name cannot be longer than 10 characters.');
        return;
    }

    ctx.reply(`[+] Spawning ${numberArg} bots with base name "${nameArg}"...`);

    for (let i = 0; i < numberArg; i++) {
        const botName = generateBotNickname(nameArg);
        spawnKahootBot(chatId, state.pin, botName, userId);
    }
});

// Inline Keyboard Button Callback Query
bot.on('callback_query', async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    const state = getOrCreateState(chatId);

    if (ctx.callbackQuery && 'data' in ctx.callbackQuery) {
        const callbackData = ctx.callbackQuery.data;
        if (!callbackData) return;

        if (callbackData === 'config_delay_btn') {
            state.awaitingInput = 'config_delay';
            await ctx.answerCbQuery();
            await ctx.reply('Please enter the new answer delay in ms (e.g. 1500 or 500-2000):');
        } else if (callbackData === 'config_percent_btn') {
            state.awaitingInput = 'config_percent';
            await ctx.answerCbQuery();
            await ctx.reply('Please enter the new correct percentage (0-100):');
        } else if (callbackData === 'bot_delay_btn') {
            state.awaitingInput = 'bot_delay';
            await ctx.answerCbQuery();
            await ctx.reply('Please enter the new bot answer delay in ms (e.g. 1500 or 500-2000):');
        } else if (callbackData === 'bot_percent_btn') {
            state.awaitingInput = 'bot_percent';
            await ctx.answerCbQuery();
            await ctx.reply('Please enter the new bot correct percentage (0-100):');
        } else if (callbackData.startsWith('answer_')) {
            if (!state.ws) {
                ctx.answerCbQuery('No active game lobby.');
                return;
            }
            const choiceIdx = parseInt(callbackData.split('_')[1], 10);
            
            if (state.isQuestionActive && state.lastAnsweredQuestionIndex < state.currentQuestionIndex) {
                // Clear autopilot timeout if manual answer submitted
                if (state.activeAnswerTimeout) {
                    clearTimeout(state.activeAnswerTimeout);
                    state.activeAnswerTimeout = undefined;
                }
                submitAnswer(chatId, state.currentQuestionIndex, choiceIdx);
                ctx.answerCbQuery(`Submitted choice ${choiceIdx}`);
                ctx.reply(`[+] Manually submitted choice ${choiceIdx} via button.`);
            } else {
                ctx.answerCbQuery('No active question or already answered.');
            }
        }
    }
});

// Text listener for pin & nickname wizard and config updates
bot.on('text', async (ctx) => {
    const chatId = ctx.chat.id;
    const state = states.get(chatId);
    if (!state) return;

    const text = ctx.message.text.trim();

    if (state.awaitingInput) {
        const userId = ctx.from?.id;
        if (!userId) return;
        const config = loadUserConfig(userId);

        if (state.awaitingInput === 'config_delay') {
            let min = 0;
            let max = 0;
            if (text.includes('-')) {
                const parts = text.split('-');
                min = parseInt(parts[0], 10);
                max = parseInt(parts[1], 10);
            } else {
                min = parseInt(text, 10);
                max = min;
            }
            if (isNaN(min) || isNaN(max) || min < 0 || max < min) {
                ctx.reply('[-] Invalid delay value. Must be a positive number or range (e.g. 1000 or 500-2000). Please try again:');
                return;
            }
            config.delayMin = min;
            config.delayMax = max;
            saveUserConfig(userId, config);
            state.awaitingInput = undefined;
            ctx.reply(`✅ Player delay configured to \`${config.delayMin === config.delayMax ? min + 'ms' : min + '-' + max + 'ms'}\`.`);
        } else if (state.awaitingInput === 'config_percent') {
            const pct = parseInt(text, 10);
            if (isNaN(pct) || pct < 0 || pct > 100) {
                ctx.reply('[-] Invalid percentage. Must be a number between 0 and 100. Please try again:');
                return;
            }
            config.correctPercentage = pct;
            saveUserConfig(userId, config);
            state.awaitingInput = undefined;
            ctx.reply(`✅ Player correct percentage configured to \`${pct}%\`.`);
        } else if (state.awaitingInput === 'bot_delay') {
            let min = 0;
            let max = 0;
            if (text.includes('-')) {
                const parts = text.split('-');
                min = parseInt(parts[0], 10);
                max = parseInt(parts[1], 10);
            } else {
                min = parseInt(text, 10);
                max = min;
            }
            if (isNaN(min) || isNaN(max) || min < 0 || max < min) {
                ctx.reply('[-] Invalid delay value. Must be a positive number or range (e.g. 1000 or 500-2000). Please try again:');
                return;
            }
            config.botDelayMin = min;
            config.botDelayMax = max;
            saveUserConfig(userId, config);
            state.awaitingInput = undefined;
            ctx.reply(`✅ Bot delay configured to \`${config.botDelayMin === config.botDelayMax ? min + 'ms' : min + '-' + max + 'ms'}\`.`);
        } else if (state.awaitingInput === 'bot_percent') {
            const pct = parseInt(text, 10);
            if (isNaN(pct) || pct < 0 || pct > 100) {
                ctx.reply('[-] Invalid percentage. Must be a number between 0 and 100. Please try again:');
                return;
            }
            config.botCorrectPercentage = pct;
            saveUserConfig(userId, config);
            state.awaitingInput = undefined;
            ctx.reply(`✅ Bot correct percentage configured to \`${pct}%\`.`);
        }
        return;
    }

    if (state.step === 'idle') return;

    if (state.step === 'awaiting_pin') {
        if (!/^\d+$/.test(text)) {
            ctx.reply('[-] Invalid PIN. Please enter numbers only:');
            return;
        }
        state.pin = text;
        state.step = 'awaiting_nickname';
        ctx.reply('PIN set. Now please enter your Nickname:');
    } else if (state.step === 'awaiting_nickname') {
        if (!text) {
            ctx.reply('[-] Nickname cannot be empty. Please enter a Nickname:');
            return;
        }
        state.nickname = text;
        state.step = 'idle';
        ctx.reply(`[+] Attempting to join game ${state.pin} as "${state.nickname}"...`);
        connectToGame(chatId, ctx);
    }
});

// Register commands for auto-completion in Telegram UI
bot.telegram.setMyCommands([
    { command: 'start', description: 'Start the wizard to join a game' },
    { command: 'answerrandom', description: 'Toggle auto-random choice answers' },
    { command: 'answeruuid', description: 'Enable autopilot via Kahoot card UUID' },
    { command: 'config', description: 'Configure player autopilot delay and accuracy' },
    { command: 'botconfig', description: 'Configure added bots delay and accuracy' },
    { command: 'addbot', description: 'Add automated bots to the current game' },
    { command: 'leave', description: 'Disconnect and leave the active game lobby' }
]).then(() => {
    console.log('[+] Telegram bot commands registered successfully.');
}).catch((err) => {
    console.warn('[!] Failed to register commands:', err.message);
});

// Start bot polling
console.log('[+] Starting Telegram Bot...');
bot.launch()
    .then(() => {
        console.log('[+] Telegram Bot successfully launched and listening!');
    })
    .catch((err) => {
        console.error('[-] Failed to start Telegram Bot:', err);
    });

// Handle graceful shutdown
process.once('SIGINT', () => {
    console.log('[+] SIGINT received. Stopping bot...');
    bot.stop('SIGINT');
});
process.once('SIGTERM', () => {
    console.log('[+] SIGTERM received. Stopping bot...');
    bot.stop('SIGTERM');
});
