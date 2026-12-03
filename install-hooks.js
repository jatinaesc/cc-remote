// Adds cc-remote hooks to ~/.claude/settings.json (backup at settings.json.bak). Run: node install-hooks.js
const fs = require('fs'), path = require('path'), os = require('os');
const f = path.join(os.homedir(), '.claude', 'settings.json');
const raw = fs.readFileSync(f, 'utf8');
fs.writeFileSync(f + '.bak', raw);
const s = JSON.parse(raw);
const hookPath = path.join(__dirname, 'hook.js').replace(/\\/g, '/');
const cmd = `node ${hookPath}`;
const entry = (timeout, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd, ...(timeout ? { timeout } : {}) }] });
s.hooks ||= {};
for (const [ev, t, m] of [['SessionStart'], ['UserPromptSubmit'], ['Stop', 86400], ['PermissionRequest', 86400],
  ['PreToolUse', 86400, 'AskUserQuestion'], ['SessionEnd']]) {
  // drop any earlier cc-remote entry, keep everyone else's hooks
  s.hooks[ev] = (s.hooks[ev] || []).filter(e => { const j = JSON.stringify(e); return !j.includes(hookPath) && !j.includes('cc-remote/hook.js'); }).concat(entry(t, m));
}
// second Stop hook: runs in the background and wakes the idle tab when a phone message comes in
s.hooks.Stop.push({ hooks: [{ type: 'command', command: cmd + ' --listen', asyncRewake: true, timeout: 86400 }] });
fs.writeFileSync(f, JSON.stringify(s, null, 2));
const n = Object.values(s.hooks).flat().flatMap(e => e.hooks || []).filter(h => String(h.command).includes(hookPath)).length;
console.log(`cc-remote hooks added to ${f} (backup: settings.json.bak). ${n} cc-remote hook entries (expected 7).`);
