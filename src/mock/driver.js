// Plays a caller's lines as text turns: waits until the agent is quiet, says the next line, hangs up at the end.
// Used for scripted demo calls, the scripted plumber and the live text mode (real Grok, no microphone).
export async function runCallerScript(calls, call, lines, { config, store }) {
  const pace = config.mock ? config.mockSpeed : 1;
  const settle = Math.max(30, 700 * pace);
  const pause = (ms) => new Promise((r) => setTimeout(r, Math.max(1, ms * pace)));
  const session = () => calls.session(call.id);
  // A reset or shutdown removes or ends the call. The script then stops quietly.
  const gone = () => store.getCall(call.id) !== call || call.status === 'ended';

  await waitFor(() => session()?.configured || gone(), 20000);
  for (const line of lines) {
    if (gone() || !session()) return;
    await session().waitIdle(settle, 90000);
    if (typeof line === 'object' && line.waitFor === 'eta') {
      await waitFor(() => store.getCase(call.caseId)?.etaAnnouncedAt || gone(), config.mock ? 60000 : 120000);
      await pause(400);
      if (session()) await session().waitIdle(settle, 90000);
      continue;
    }
    await pause(600);
    calls.say(call.id, line);
  }
  if (gone()) return;
  if (session()) await session().waitIdle(settle, 90000);
  await pause(800);
  if (gone()) return;
  calls.endCall(call.id, call.role === 'tenant' ? 'Caller hung up' : 'Contractor hung up');
}

export function waitFor(check, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out'));
      }
    }, 20);
  });
}
