// Fake `claude -p` for UI tests: writes a transcript like the real CLI and fires the same hooks.
// Prompt containing "ask" -> replies with a ccr-ask question block (like a real background run).
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
const cwd = process.cwd();
const dir = path.join(process.env.CCR_PROJECTS, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const tp = path.join(dir, `${sid}.jsonl`);
const hook = ev => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'hook.js')],
    { input: JSON.stringify({ session_id: sid, cwd, transcript_path: tp, ...ev }), env: process.env });
  return String(r.stdout || '');
};
const row = o => fs.appendFileSync(tp, JSON.stringify({ cwd, sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n');
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

let prompt = fs.readFileSync(0, 'utf8');
if (!fs.existsSync(tp)) row({ type: 'ai-title', aiTitle: 'Fake: ' + prompt.replace(/^[\s\S]*?:\n\n/, '').slice(0, 30) });
hook({ hook_event_name: 'SessionStart', source: args.includes('--resume') ? 'resume' : 'startup' });
for (let turn = 0; turn < 5 && prompt; turn++) {
  hook({ hook_event_name: 'UserPromptSubmit', prompt });
  row({ type: 'user', message: { role: 'user', content: prompt } });
  sleep(1500); // long enough for the phone to show "working"
  const said = prompt.replace(/^[\s\S]*?:\n\n/, '');
  const text = /\bask\b/i.test(said)
    ? 'Sir, one question below.\n\n```ccr-ask\n' + JSON.stringify({ questions: [{ question: 'Which colour for the button?', header: 'Colour', multiSelect: false,
        options: [{ label: 'Orange', description: 'Brand colour' }, { label: 'Blue', description: 'Calmer' }] }] }) + '\n```'
    : `Fake reply to: ${said}`;
  row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const out = hook({ hook_event_name: 'Stop', last_assistant_message: text });
  prompt = out ? JSON.parse(out).reason : ''; // held phone messages come back as a block
}
