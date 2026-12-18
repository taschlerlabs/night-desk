// Company rules that never depend on a model: the demo clock, office hours, emergencies, safety steps, the plan.

// Wall-clock parts in Vienna for any instant.
export function viennaParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Vienna',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return { ...parts, hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

export const clockTime = (date) => {
  const p = viennaParts(date);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
};

// Demo clock. With config.clock set, the app's time starts there at server start and at every reset, then ticks.
// The board, the timeline, the drafts, the agent and the office-hours rule all show the story's evening instead
// of the real time on stage. Durations still use Date.now().
let clockOffset = 0;
let clockStarted = false;
export function startDemoClock(config) {
  clockOffset = config && config.clock ? new Date(config.clock).getTime() - Date.now() : 0;
  clockStarted = true;
}
export const nowMs = () => Date.now() + clockOffset;
export const demoNow = () => new Date(nowMs());

export function rulesNow(config) {
  if (!config.clock) return new Date();
  return clockStarted ? demoNow() : new Date(config.clock);
}

// Mon to Fri 08:00 to 16:00, Vienna time. Public holidays are not modeled.
export function isOfficeOpen(date) {
  const p = viennaParts(date);
  return !['Sat', 'Sun'].includes(p.weekday) && p.hour >= 8 && p.hour < 16;
}
