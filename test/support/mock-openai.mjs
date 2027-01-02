// A tiny stand-in for OpenAI's Responses API, like mock-anthropic.mjs. It lets the
// tests drive the *real* Codex end to end, offline, with scripted replies.
import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/** Where the real Codex lives, or null to skip its tests. `CODEX` names one that isn't on the PATH. */
export const codexPath = (() => {
  if (process.env.CODEX) return process.env.CODEX;
  try { return execFileSync('which', ['codex'], { encoding: 'utf8', stdio: 'pipe' }).trim(); } catch { /* Perhaps in the ChatGPT app. */ }
  const app = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  try { accessSync(app, constants.X_OK); return app; } catch { return null; }
})();

/** Have Codex in this throwaway home talk to the mock. */
export function useMock(env, url, extra = '') {
  const home = path.join(env.HOME, '.codex');
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'config.toml'), `model_provider = "mock"\n${extra}\n[model_providers.mock]\nname = "Mock"\nbase_url = "${url}/v1"\nenv_key = "MOCK_KEY"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
  return { ...env, CODEX_HOME: home, MOCK_KEY: 'mock' };
}

let n = 0;
export const words = (text) => ({ type: 'message', id: `msg_${++n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
export const call = (name, args, more = {}) => ({ type: 'function_call', id: `fc_${++n}`, call_id: `call_${n}`, name, arguments: JSON.stringify(args), status: 'completed', ...more });
export const run = (cmd, more = {}) => call('exec_command', { cmd, ...more });
/** Ask you to run it outside the sandbox. */
export const runFreely = (cmd, justification) => run(cmd, { sandbox_permissions: 'require_escalated', ...(justification ? { justification } : {}) });
export const patch = (body) => ({ type: 'custom_tool_call', id: `ctc_${++n}`, call_id: `call_${n}`, name: 'apply_patch', input: `*** Begin Patch\n${body}\n*** End Patch`, status: 'completed' });

/**
 * @param reply (body, lastUserText, outputs since then) => output items, or { status, body } to fail
 */
export function startOpenAI(reply, { delay = 1, port = 0, title = () => 'A named chat' } = {}) {
  const requests = [], names = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      if (!req.url.startsWith('/v1/responses') || req.method !== 'POST') return res.writeHead(404).end('{}');
      const body = JSON.parse(raw), said = JSON.stringify(body.input);
      const naming = `${body.instructions ?? ''}${said}`.includes('You name conversations');
      (naming ? names : requests).push(body);
      const at = body.input.findLastIndex((x) => x.role === 'user');
      const text = body.input[at].content.at(-1).text ?? ''; // Anything before it is a picture, or what was said to Claude.
      const out = naming ? [words(JSON.stringify({ title: title(text) }))] : reply(body, text, body.input.slice(at).filter((x) => /_output$/.test(x.type)).map((x) => (typeof x.output === 'string' ? x.output : JSON.stringify(x.output))));
      if (out.status) return res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const id = `resp_${++n}`; let k = 0;
      const send = async (type, data) => { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: k++, ...data })}\n\n`); if (delay) await new Promise((ok) => setTimeout(ok, delay)); };
      await send('response.created', { response: { id, status: 'in_progress', output: [] } });
      for (const [output_index, item] of out.entries()) {
        await send('response.output_item.added', { output_index, item: item.type === 'message' ? { ...item, content: [] } : item });
        if (item.type === 'message') for (const delta of item.content[0].text.match(/[\s\S]{1,12}/g) ?? []) await send('response.output_text.delta', { item_id: item.id, output_index, content_index: 0, delta });
        await send('response.output_item.done', { output_index, item });
      }
      await send('response.completed', { response: { id, status: 'completed', output: out, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 120 } } });
      res.end();
    });
  });
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, requests, names, close: () => server.close() })));
}
