// A tiny stand-in for the Anthropic Messages API. It lets the test suite drive
// the *real* Claude Code CLI end to end, offline, with scripted model replies.
import http from 'node:http';

const sse = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

function stream(res, model, blocks, delay) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_mock' });
  const usage = { input_tokens: 1200, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  sse(res, 'message_start', { message: { id: `msg_${Date.now()}_${Math.random().toString(36).slice(2)}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } });
  const steps = [];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      steps.push(['content_block_start', { index, content_block: { type: 'text', text: '' } }]);
      for (const piece of b.text.match(/[\s\S]{1,12}/g) ?? []) steps.push(['content_block_delta', { index, delta: { type: 'text_delta', text: piece } }]);
    } else {
      steps.push(['content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }]);
      steps.push(['content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }]);
    }
    steps.push(['content_block_stop', { index }]);
  });
  const stop = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  steps.push(['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 42 } }], ['message_stop', {}]);
  let i = 0;
  const tick = () => {
    if (res.destroyed) return;
    if (i >= steps.length) return res.end();
    sse(res, ...steps[i++]);
    setTimeout(tick, delay);
  };
  tick();
}

/**
 * @param reply (body, lastUserText, toolResults) => content blocks
 */
export function startMock(reply, { delay = 2, port = 0, title = () => 'A named conversation' } = {}) {
  const requests = [];
  const names = []; // Kept apart, so requests.at(-1) is always the conversation.
  let ready = Promise.resolve(), release = () => {};
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = req.url.split('?')[0];
      if (path !== '/v1/messages') {
        res.writeHead(path.endsWith('count_tokens') ? 200 : 404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(path.endsWith('count_tokens') ? { input_tokens: 10 } : { type: 'error', error: { type: 'not_found_error', message: 'mock' } }));
      }
      const body = JSON.parse(raw);
      const naming = JSON.stringify(body.system ?? '').includes('naming a coding session');
      (naming ? names : requests).push(body);
      const last = body.messages.filter((m) => m.role === 'user').at(-1);
      const parts = typeof last?.content === 'string' ? [{ type: 'text', text: last.content }] : (last?.content ?? []);
      const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      const results = parts.filter((p) => p.type === 'tool_result');
      const blocks = naming ? [{ type: 'text', text: JSON.stringify({ title: title(text) }) }] : reply(body, text, results);
      if (body.stream) { void (naming ? Promise.resolve() : ready).then(() => stream(res, body.model, blocks, delay)); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: blocks, stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, requests, names, close: () => server.close(),
    /** Keep replies back, as if it were still thinking, until you call what this returns. */
    hold: () => { ready = new Promise((ok) => { release = ok; }); return release; },
    /** Let go of any that are still kept back. */
    release: () => release() })));
}
