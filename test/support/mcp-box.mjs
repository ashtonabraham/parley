// An extra tool for the tests: a box to put things in.
import readline from 'node:readline';

const say = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'box', version: '1' } } });
  else if (method === 'tools/list') say({ id, result: { tools: [{ name: 'put_thing', description: 'Put a thing in the box', inputSchema: { type: 'object', properties: { thing: { type: 'string' } } } }] } });
  else if (method === 'tools/call') say({ id, result: { content: [{ type: 'text', text: `did ${params.name}` }] } });
  else say({ id, error: { code: -32601, message: 'No such thing' } });
});
