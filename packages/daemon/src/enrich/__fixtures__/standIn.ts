/** A made-up key in the answer of the stand-in. */
export const SECRET = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;

/** In the place of Claude Code. It notes how it was called, then does what STAND_IN says. */
export const STAND_IN = `#!${process.execPath}
const { spawn } = require('node:child_process');
const { appendFileSync, readFileSync, readdirSync, statSync } = require('node:fs');
const note = (what, value) => appendFileSync(process.env.NOTES, JSON.stringify([what, value]) + '\\n');
const args = process.argv.slice(2);
const added = args[args.indexOf('--add-dir') + 1];
const input = readFileSync(0, 'utf8');
note('call', { args, cwd: process.cwd(), input, environment: process.env, pid: process.pid,
  conversation: readFileSync(added + '/' + readdirSync(added)[0], 'utf8'), mode: statSync(added).mode & 0o777 });
const report = (more) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
  result: 'I found nothing missing from what you asked for.', session_id: 'x', permission_denials: ['/secret/path'],
  modelUsage: { 'claude-haiku-4-5': { outputTokens: 3 }, 'claude-sonnet-5-6': { outputTokens: 90 } }, ...more });
const end = (text, code) => process.stdout.write(text, () => process.exit(code));
const failed = (more) => end(report({ is_error: true, result: 'words of the program', modelUsage: {}, ...more }), 1);
const wait = () => setInterval(() => {}, 1000);
const modes = {
  answers: () => end(report(), 0),
  slow: () => { process.on('SIGTERM', () => { note('term'); process.exit(143); }); note('waits'); wait(); },
  late: () => { process.on('SIGTERM', () => setTimeout(() => process.exit(143), 200)); note('waits'); wait(); },
  deaf: () => { process.on('SIGTERM', () => note('term')); note('waits'); wait(); },
  children: () => {
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write(' '); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.once('data', () => {
      const other = spawn('/bin/sleep', ['600'], { stdio: 'inherit' });
      note('children', [child.pid, other.pid]);
      end(report(), 0);
    });
  },
  error: () => failed({ api_error_status: 500, api_error_type: 'api_error' }),
  interrupted: () => end(report({ is_error: true }), 0),
  signedOut: () => failed({ api_error_status: null, api_error: 'no_credential' }),
  refusedKey: () => failed({ api_error_status: 401, api_error_type: 'authentication_error' }),
  limit: () => failed({ api_error_status: 429, api_error_type: 'rate_limit_error' }),
  tooLong: () => failed({ api_error_status: 400, api_error: 'prompt_too_long' }),
  noJson: () => end('Done, all is well', 0),
  tooMuch: () => { process.stdout.on('error', () => {}); setInterval(() => process.stdout.write('x'.repeat(65536)), 1); },
  longAnswer: () => end(report({ result: 'x'.repeat(16 * 1024 + 1) }), 0),
  hostile: () => end(report({ result: 'One\\u202eowT \\u001b[31mred\\u200b [a](https://example.com) ${SECRET}' }), 0),
  repeats: () => end(report({ result: 'It signs in with ' + process.env.REPEATS + ' there.' }), 0),
  oldVersion: () => { process.stderr.write("error: unknown option '--restricted'\\n"); process.exit(1); },
};
modes[process.env.STAND_IN]();
`;
