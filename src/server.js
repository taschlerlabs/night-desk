import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig();
const app = createApp(config);
const port = await app.listen();
const key = config.accessKey ? `key=${config.accessKey}` : '';
const url = (path, query = '') => `http://localhost:${port}${path}${[query, key].filter(Boolean).length ? `?${[query, key].filter(Boolean).join('&')}` : ''}`;

console.log(`Night Desk running in ${config.mock ? 'MOCK mode (no xAI calls)' : 'LIVE mode (xAI API)'}`);
console.log(`  Dashboard        ${url('/')}`);
console.log(`  Tenant phone     ${url('/phone')}`);
console.log(`  Plumber phone    ${url('/plumber', 'role=contractor&id=plumber-1')}`);
console.log(`  MCP for Mazed    ${url('/mcp')}`);

const stop = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
