// A normal MCP SDK client for diagnostics and for a chat whose tool catalog was
// created before registration. Calls the same stdio tools as Codex; no CLI bypass.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [name = 'gemini_health', inputFile] = process.argv.slice(2);
const client = new Client({ name: 'gemini-local-mcp-client', version: '0.6.0' });
const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env, stderr: 'inherit' });
try {
  await client.connect(transport);
  if (name === '--list') console.log(JSON.stringify(await client.listTools(), null, 2));
  else {
    const args = inputFile ? JSON.parse(readFileSync(inputFile === '-' ? 0 : inputFile, 'utf8').replace(/^\uFEFF/, '')) : {};
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 65000 });
    if (response.isError) { console.error(response.content?.find(item => item.type === 'text')?.text || 'MCP tool failed.'); process.exitCode = 1; }
    else console.log(JSON.stringify(response.structuredContent || JSON.parse(response.content[0].text), null, 2));
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await client.close(); }
