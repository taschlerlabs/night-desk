// Entry point: npm start.
import { loadConfig } from './config.js';
import { createApp } from './app.js';

// npm run start:mock passes --mock. A flag works in every terminal, a variable in front of the command doesn't on Windows.
const config = loadConfig({}, process.argv.includes('--mock') ? { ...process.env, NIGHTDESK_MOCK: '1' } : process.env);
const app = createApp(config);
const port = await app.listen();
// The startup lines never show the real key: add your own NIGHTDESK_KEY in place of ***.
const key = config.accessKey ? 'key=***' : '';
const url = (path, query = '') => `http://localhost:${port}${path}${[query, key].filter(Boolean).length ? `?${[query, key].filter(Boolean).join('&')}` : ''}`;

const MODE_LINE = {
  mazed: `MAZED mode: no xAI key, ${config.tenantModel} and ${config.plumberModel} on Mazed carry the calls, ${config.reasoningModel} reasons, demo buttons play scripted calls`,
  xai: 'XAI mode: live xAI voice and text API',
  scripted: 'SCRIPTED mode: scripted calls only, nothing is phoned',
};
console.log(`Night Desk running in ${MODE_LINE[config.runMode]}`);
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
