// Adds cc-remote hooks to ~/.claude/settings.json (backup at settings.json.cc-remote.bak).
// Run: node install-hooks.js            install, or refresh after moving the folder
//      node install-hooks.js --uninstall remove only cc-remote's entries
//      add --profile NAME               use claudeDir and port from profiles/NAME/config.json
const fs = require('fs'), path = require('path'), os = require('os');
const profile = (process.argv.slice(2).join(' ').match(/--profile[ =]([\w-]+)/) || [])[1];
const cfg = profile ? JSON.parse(fs.readFileSync(path.join(__dirname, 'profiles', profile, 'config.json'), 'utf8')) : {};
const f = path.join(cfg.claudeDir || path.join(os.homedir(), '.claude'), 'settings.json');
const uninstall = process.argv.includes('--uninstall');
const raw = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '{}';
const s = JSON.parse(raw);
const hookPath = path.join(__dirname, 'hook.js').replace(/\\/g, '/');
const cmd = `node "${hookPath}"${cfg.port ? ` --port ${cfg.port}` : ''}`; // quoted: install folders may contain spaces
const ours = e => { const j = JSON.stringify(e); return j.includes(hookPath) || j.includes('cc-remote/hook.js'); };
const entry = (timeout, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd, ...(timeout ? { timeout } : {}) }] });
s.hooks ||= {};
// back up only a file without our hooks, so a re-run never replaces the clean copy
const bak = f + '.cc-remote.bak';
if (fs.existsSync(f) && !Object.values(s.hooks).flat().some(ours)) fs.writeFileSync(bak, raw);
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
  ? `cc-remote hooks removed from ${f} (backup: ${path.basename(bak)}). ${n} cc-remote hook entries left (expected 0).`
  : `cc-remote hooks added to ${f} (backup: ${path.basename(bak)}). ${n} cc-remote hook entries (expected 7).`);
