// npm run mock: the whole story in the terminal, with no API key.
// Usage: npm run mock [-- --scenario locked_out] [-- --speed 0.2] [-- --serve]
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { waitFor } from '../src/mock/driver.js';

const { values: opts } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'main_demo' },
    speed: { type: 'string', default: process.env.NIGHTDESK_MOCK_SPEED || '0.25' },
    serve: { type: 'boolean', default: false },
  },
});

const config = loadConfig({ mock: true, mockSpeed: Number(opts.speed), snapshotPath: '', port: Number(process.env.PORT || 0) }, { ...process.env, NIGHTDESK_MOCK: '1' });
const app = createApp(config);
const port = await app.listen();
console.log(`Mock Night Desk on http://localhost:${port}/ (speed ${config.mockSpeed}), scenario ${opts.scenario}\n`);

const t0 = Date.now();
const seen = new Set();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} s`;
app.store.subscribe((state) => {
  for (const entry of state.timeline) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    console.log(`${stamp()}  ${entry.kind.padEnd(8)} ${entry.title}${entry.reason ? `  [${entry.reason}]` : ''}`);
  }
});

const call = app.runScenario(opts.scenario);
if (!call) {
  console.error(`Unknown scenario ${opts.scenario}`);
  process.exit(2);
}
await waitFor(() => app.store.state.calls.every((c) => ['ended', 'missed'].includes(c.status)), 300000);
await new Promise((r) => setTimeout(r, 300));

const caseRecord = app.store.state.cases.at(-1);
for (const action of caseRecord.actions.filter((a) => a.state === 'waiting_approval')) app.orchestrator.approve(caseRecord.id, action.id);
await new Promise((r) => setTimeout(r, 100));

console.log('\nTranscript');
for (const c of app.store.state.calls) {
  console.log(`  ${c.id} ${c.role}`);
  for (const line of c.transcript.filter((l) => l.role !== 'system')) console.log(`    ${line.role.padEnd(10)} ${line.text}`);
}
console.log(`\nCase ${caseRecord.id}: ${caseRecord.categoryLabel}, emergency ${caseRecord.emergency}, ${caseRecord.status}`);
for (const a of caseRecord.actions) console.log(`  ${a.state.padEnd(16)} ${a.label}${a.detail ? `  (${a.detail})` : ''}`);
for (const a of caseRecord.actions.filter((x) => x.message)) {
  console.log(`\n--- ${a.label} -> ${a.message.to}${a.message.subject ? `\nSubject: ${a.message.subject}` : ''}\n${a.message.body}`);
}

const open = caseRecord.actions.filter((a) => a.state !== 'done');
const ok = open.length === 0;
console.log(`\n${ok ? 'PASS' : 'FAIL'}: ${caseRecord.actions.length} actions, ${open.length} not done, ${((Date.now() - t0) / 1000).toFixed(1)} s`);

if (opts.serve) console.log(`Serving the finished board on http://localhost:${port}/ until Ctrl+C`);
else {
  await app.close();
  process.exit(ok ? 0 : 1);
}
