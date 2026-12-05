// Adds cc-remote hooks to ~/.claude/settings.json (backup at settings.json.bak).
// Run: node install-hooks.js            install, or refresh after moving the folder
//      node install-hooks.js --uninstall remove only cc-remote's entries
const fs = require('fs'), path = require('path'), os = require('os');
const f = path.join(os.homedir(), '.claude', 'settings.json');
const uninstall = process.argv.includes('--uninstall');
const raw = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '{}';
if (fs.existsSync(f)) fs.writeFileSync(f + '.bak', raw);
const s = JSON.parse(raw);
const hookPath = path.join(__dirname, 'hook.js').replace(/\\/g, '/');
const cmd = `node "${hookPath}"`; // quoted: install folders may contain spaces
const ours = e => { const j = JSON.stringify(e); return j.includes(hookPath) || j.includes('cc-remote/hook.js'); };
const entry = (timeout, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd, ...(timeout ? { timeout } : {}) }] });
s.hooks ||= {};
// drop any earlier cc-remote entry (any install folder), keep everyone else's hooks
for (const ev of Object.keys(s.hooks)) {
  s.hooks[ev] = (s.hooks[ev] || []).filter(e => !ours(e));
  if (!s.hooks[ev].length) delete s.hooks[ev];
}
if (!uninstall) {
  for (const [ev, t, m] of [['SessionStart'], ['UserPromptSubmit'], ['Stop', 86400], ['PermissionRequest', 86400],
    ['PreToolUse', 86400, 'AskUserQuestion'], ['SessionEnd']]) (s.hooks[ev] ||= []).push(entry(t, m));
  // second Stop hook: runs in the background and wakes the idle tab when a phone message comes in
  s.hooks.Stop.push({ hooks: [{ type: 'command', command: cmd + ' --listen', asyncRewake: true, timeout: 86400 }] });
}
if (!Object.keys(s.hooks).length) delete s.hooks;
fs.mkdirSync(path.dirname(f), { recursive: true });
fs.writeFileSync(f, JSON.stringify(s, null, 2));
const n = Object.values(s.hooks || {}).flat().flatMap(e => e.hooks || []).filter(h => String(h.command).includes(hookPath)).length;
console.log(uninstall
  ? `cc-remote hooks removed from ${f} (backup: settings.json.bak). ${n} cc-remote hook entries left (expected 0).`
  : `cc-remote hooks added to ${f} (backup: settings.json.bak). ${n} cc-remote hook entries (expected 7).`);
