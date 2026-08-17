const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs-extra');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'bot_storage');
fs.ensureDirSync(DATA_DIR);

// Store active running processes in memory
// runningBots: botId -> { process, logs: [] }
const runningBots = new Map();

// Redact bot tokens from console output
function sanitizeOutput(text) {
  // Generic heuristic to redact long tokens (adjust as necessary)
  const tokenRegex = /[MN][A-Za-z0-9_\-\.]{20,}/g;
  return text.replace(tokenRegex, '[REDACTED_DISCORD_TOKEN]');
}

// Broadcast logs to active WebSocket clients for a botId
function broadcastLog(botId, message) {
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN && client.botId === botId) {
      client.send(JSON.stringify({ type: 'output', data: message }));
    }
  });
}

// 1. Deploy Real Bot Process
app.post('/api/bots/deploy', async (req, res) => {
  try {
    const { botId, token, botCode } = req.body;
    if (!botId || !token) return res.status(400).json({ error: 'botId and token are required' });

    const botDir = path.join(DATA_DIR, botId);
    fs.ensureDirSync(botDir);

    // Default index.js for a simple discord.js bot (used if no botCode is provided)
    const defaultCode = `const { Client, GatewayIntentBits } = require('discord.js');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.on('ready', () => console.log(` + "`" + `[SUCCESS] Logged in as ${client.user.tag}!` + "`" + `));
client.login(process.env.DISCORD_TOKEN);
`;

    // Save index.js and package.json for the bot
    await fs.writeFile(path.join(botDir, 'index.js'), botCode || defaultCode);
    await fs.writeFile(
      path.join(botDir, 'package.json'),
      JSON.stringify({
        name: botId,
        version: '1.0.0',
        main: 'index.js',
        dependencies: { 'discord.js': '^14.14.0' }
      }, null, 2)
    );

    // Kill existing process if running
    if (runningBots.has(botId)) {
      try { runningBots.get(botId).process.kill(); } catch (e) {}
    }

    // Start bot child process
    const botProc = spawn('node', ['index.js'], {
      cwd: botDir,
      env: { ...process.env, DISCORD_TOKEN: token }
    });

    const botData = { process: botProc, logs: [`[SYSTEM] Process spawned for ${botId}\n`] };

    botProc.stdout.on('data', (chunk) => {
      const output = sanitizeOutput(chunk.toString('utf8'));
      botData.logs.push(output);
      broadcastLog(botId, output);
    });

    botProc.stderr.on('data', (chunk) => {
      const output = sanitizeOutput(chunk.toString('utf8'));
      botData.logs.push(output);
      broadcastLog(botId, output);
    });

    botProc.on('close', (code) => {
      const log = `[SYSTEM] Process exited with code ${code}\n`;
      botData.logs.push(log);
      broadcastLog(botId, log);
    });

    runningBots.set(botId, botData);

    res.json({ success: true, message: 'Bot process started' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Power Actions (stop/kill)
app.post('/api/bots/:botId/power', async (req, res) => {
  try {
    const { botId } = req.params;
    const { action } = req.body;
    const bot = runningBots.get(botId);

    if (!bot && action !== 'start') return res.status(400).json({ error: 'Bot not found' });

    try {
      if (action === 'stop' || action === 'kill') {
        bot.process.kill();
        runningBots.delete(botId);
      } else {
        return res.status(400).json({ error: 'Unsupported action. Use stop or kill.' });
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. WebSocket Terminal Logs Connection
wss.on('connection', (ws, req) => {
  try {
    const urlParams = new URLSearchParams(req.url.split('?')[1]);
    const botId = urlParams.get('botId');
    if (!botId) return ws.close(1008, 'botId required');

    ws.botId = botId;
    const bot = runningBots.get(botId);
    if (bot && bot.logs.length > 0) {
      // catch-up logs for new connection
      ws.send(JSON.stringify({ type: 'output', data: bot.logs.join('') }));
    } else {
      ws.send(JSON.stringify({ type: 'output', data: '[SYSTEM] Waiting for process output...\n' }));
    }
  } catch (e) {
    ws.close();
  }
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => console.log(`Control plane live on port ${PORT}`));
