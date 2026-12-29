// Claude Code hook bridge: forwards the hook's stdin JSON to cc-remote and prints the reply.
// If the server is not running, exits silently so Claude Code behaves normally.
const http = require('http');

// `claude -p` runs that cc-remote did not start (scripts, plugins) are not chats: keep them off the phone
if (process.env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli' && process.env.CCR_HEADLESS !== '1') process.exit(0);
const port = +process.argv[process.argv.indexOf('--port') + 1] || +process.env.CCR_PORT || 8787;

let raw = '';
process.stdin.on('data', c => (raw += c));
// --listen: async Stop hook (asyncRewake). Waits for a phone message; exit 2 + stderr wakes the idle desk tab with it.
const listen = process.argv.includes('--listen');
process.stdin.on('end', () => {
  const req = http.request({ host: '127.0.0.1', port, path: listen ? '/hook/listen' : '/hook/event', method: 'POST',
    // x-ccr-headless: this Claude was started by the server for a phone reply, not a desk tab
    headers: { 'content-type': 'application/json', 'x-ccr': '1', 'x-ccr-headless': process.env.CCR_HEADLESS === '1' ? '1' : '0' } }, res => {
    let out = '';
    res.on('data', c => (out += c));
    // only a 200 carries hook output; never feed a server error to Claude
    res.on('end', () => {
      if (listen) { if (out && res.statusCode === 200) { process.stderr.write(out); process.exit(2); } process.exit(0); }
      if (out && res.statusCode === 200) process.stdout.write(out); process.exit(0);
    });
  });
  req.on('error', () => process.exit(0));
  // connect timeout only; a Stop hook may then wait as long as its hook "timeout" allows
  const t = setTimeout(() => process.exit(0), 1500);
  req.on('socket', s => s.on('connect', () => clearTimeout(t)));
  req.end(raw);
});
