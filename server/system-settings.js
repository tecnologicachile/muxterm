const fs = require('fs');
const path = require('path');

const SETTINGS_PATH = path.join(require('./paths').dataDir, 'system-settings.json');

const DEFAULTS = {
  autoUpdateEnabled: true,
  lastAutoUpdateCheck: null,
  lastAutoUpdateTriggered: null,
  // OpenAI API key used for voice transcription (Whisper). Never returned raw to the client.
  openaiApiKey: '',
  // When Claude Code offers no suggested reply, ask OpenAI for one (same key).
  replySuggestions: false,
  // osTicket MCP (HTTP) for the Tickets panel. The key is never returned raw.
  osticketMcpUrl: '',
  osticketMcpKey: ''
};

function read() {
  try {
    if (!fs.existsSync(SETTINGS_PATH)) return { ...DEFAULTS };
    const raw = fs.readFileSync(SETTINGS_PATH, 'utf8');
    const data = JSON.parse(raw);
    return { ...DEFAULTS, ...data };
  } catch (e) {
    return { ...DEFAULTS };
  }
}

function write(settings) {
  try {
    const dir = path.dirname(SETTINGS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const current = read();
    const merged = { ...current, ...settings };
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2));
    return merged;
  } catch (e) {
    return null;
  }
}

// Server-only accessor for the OpenAI key (callers must never expose this to the client).
function getOpenAiKey() {
  const key = (read().openaiApiKey || '').trim();
  return key || (process.env.OPENAI_API_KEY || '').trim();
}

module.exports = { read, write, DEFAULTS, getOpenAiKey };
