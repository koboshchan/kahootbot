# Kahoot Telegram Bot

A multi-user Telegram Bot client written in TypeScript that allows players to join Kahoot! game sessions, answer questions manually via inline keyboards, configure autopilot modes (random or correct answers sourced from Kahoot creator metadata), and spawn multiple automated bots into the game.

It features a robust client engine that implements the Kahoot! protocol—including solving the cryptographic join challenge and handling the CometD-over-WebSocket connection loop—while keeping multiple concurrent user sessions completely isolated.

---

## Features

- **Guided Join Flow:** Prompt-based wizard (`/start`) to easily collect the Game PIN and nickname.
- **2x2 Interactive Answer Grid:** During active questions, the bot presents a 2x2 grid of inline buttons (`0`, `1`, `2`, `3`) to submit manual answers directly.
- **Autopilot Modes:**
  - **Random (`/answerrandom`):** Automatically submits random choices.
  - **UUID Autopilot (`/answeruuid <uuid>`):** Downloads the correct answers for a quiz using the Kahoot! creator API and auto-submits correct choices.
- **Bot Lobby Spawning (`/addbot <name> <number>`):** Spawns any number of autonomous bot players with length-compliant, unique nicknames (using a suffix derived from a SHA-256 hash). These bots join the lobby and solve questions automatically.
- **Flexible Configuration:**
  - **Player Configuration (`/config`):** Opens an inline menu to configure answer delay (in milliseconds or min-max range) and correctness accuracy (0-100%) for the player's autopilot.
  - **Bots Configuration (`/botconfig`):** Opens an inline menu to set custom delay and correctness accuracy parameters for all spawned bots.
- **Proxy Support:** Outbound connections (Telegram API and Kahoot API/WebSockets) route via system proxies (defined via `HTTPS_PROXY` / `HTTP_PROXY` environment variables).
- **Lightweight Deployment:** Leverages `esbuild` to bundle and minify all source files and npm dependencies into a single self-contained ~480 KB JS file, eliminating production `node_modules` inside the Docker image.

---

## Prerequisites

- [Node.js](https://nodejs.org/) (v20+ recommended) OR [Docker & Docker Compose](https://www.docker.com/)
- A Telegram Bot Token (obtainable from [@BotFather](https://t.me/BotFather))

---

## Getting Started

### 1. Configuration Setup

Copy the environment template file to create your active configuration:

```bash
cp .env.example .env
```

Open `.env` and fill in your Telegram Bot Token:

```env
TELEGRAM_BOT_TOKEN=your_telegram_bot_token_here
HTTPS_PROXY=optional_proxy_url
```

---

### 2. Execution Methods

#### Option A: Running via Docker Compose (Recommended)

Docker Compose builds the application inside a multi-stage container. The build process resolves typescript compilation and dependencies via `esbuild`, producing a highly optimized runtime image that mounts host `./data` for configuration persistence.

To start the bot in background daemon mode:

```bash
docker-compose up --build -d
```

To view logs and monitor status:

```bash
docker-compose ps
docker-compose logs -f
```

To stop the services:

```bash
docker-compose down
```

#### Option B: Running Locally

If running outside Docker:

1. Install project dependencies:
   ```bash
   npm install
   ```
2. Start the development server using `ts-node`:
   ```bash
   npm start
   ```

---

## Bot Commands Reference

| Command | Description |
| :--- | :--- |
| `/start` | Initiates the guided login wizard (asks for Game PIN, then Nickname) to join a session. |
| `/config` | Opens the configuration menu (inline buttons) to update your autopilot delay and accuracy. |
| `/botconfig` | Opens the configuration menu (inline buttons) to update delay and accuracy for added bots. |
| `/addbot <name> <num>` | Spawns `<num>` automated bots into the current game with names starting with `<name>`. |
| `/answerrandom` | Configures autopilot to answer questions with random choices. |
| `/answeruuid <uuid>` | Loads answer mappings for the quiz UUID and enables correct autopilot solving. |
| `/leave` | Gracefully disconnects the main player and all associated bots from the active lobby. |

> [!NOTE]
> All user autopilot configurations, including delay ranges and accuracy percentages, are persistently saved to `data/{userId}.json` and mounted to the host, ensuring settings survive restarts.

---

## Project Structure

```text
├── .dockerignore        # Excludes local files and dependencies from Docker context
├── .env.example         # Template for environment settings
├── Dockerfile           # Multi-stage Docker build utilizing esbuild bundling
├── bot.ts               # Core bot and protocol implementation (Telegraf, WS client, challenge solver)
├── data/                # Persistent JSON configurations (mounted as host volume)
├── docker-compose.yml   # Docker Compose configuration file
├── package.json         # Node.js project manifest
├── tsconfig.json        # TypeScript configuration settings
└── README.md            # Project documentation
```
