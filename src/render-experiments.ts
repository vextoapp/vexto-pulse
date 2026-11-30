// Public /experiments page (v5): every change Mo recorded, what he expected, and whether it worked.
// Failures stay published. Only experiment data appears here, never anything else from /insights.
import { type ExperimentView, METRICS, VERDICT_LABEL, countLabel, formatValue } from './experiments.ts';
import { CSS, HEAD_ICONS, esc } from './render.ts';

const PULSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12h4l2-5 4 10 2.5-5H22"/></svg>';

// A UTC day as "1 Dec 2026". Days are UTC dates, so they're shown as dates, not times.
const date = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function entry(e: ExperimentView): string {
  const m = METRICS[e.metric];
  const status = e.verdict ? VERDICT_LABEL[e.verdict] : `Measuring, verdict on ${date(e.verdict_on)}`;
  const after = e.verdict || e.after.n ? `${formatValue(e.metric, e.after.value)} <span>(${countLabel(e.metric, e.after.n)}${e.verdict ? '' : ' so far'})</span>` : 'not measured yet';
  return `<li>
    <div class="exp-head"><h2>${esc(e.app)}: ${esc(e.change)}</h2><span class="verdict ${e.verdict ?? 'measuring'}">${esc(status)}</span></div>
    <p class="expect">Expected: ${esc(e.expect)}</p>
    <p class="numbers">${m.label}: ${formatValue(e.metric, e.before.value)} <span>(${countLabel(e.metric, e.before.n)})</span> → ${after}</p>
    <p class="when">Changed ${date(e.changed_on)}${e.verdict ? ` · verdict ${date(e.verdict_on)}` : ''}</p>
  </li>`;
}

export function renderExperiments(list: ExperimentView[]): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
${HEAD_ICONS}
<title>Experiments · Vexto Pulse</title>
<meta name="description" content="Changes Mohammad Syed made to his apps, what he expected, and whether it worked.">
<link rel="preload" href="/geist.woff2" as="font" type="font/woff2" crossorigin>
<style>${CSS}${PAGE_CSS}</style>
</head>
<body>
<main>
  <p class="brand"><a href="/">${PULSE}Vexto Pulse</a></p>
  <h1>Experiments</h1>
  <p class="meta intro">Each entry is a change I made to one of my apps, what I expected, and the number that should move. Pulse compares the 4 weeks before the change with the 4 weeks after and calls it only when the change is bigger than normal day-to-day noise. Entries are public from the day I record them, and the ones that didn’t work stay published.</p>
  ${list.length ? `<ul class="exps">${list.map(entry).join('')}</ul>` : '<p class="quiet empty">No experiments yet.</p>'}
  <footer>Built and run by <a href="https://mohammadsyed.com">Mohammad Syed</a>. <a href="/">Status of every app</a>.</footer>
</main>
</body>
</html>`;
}

const PAGE_CSS = `
.brand a{display:flex;align-items:center;gap:.5rem;text-decoration:none}
.intro{max-width:40rem;margin-bottom:2rem}
.exps{list-style:none;margin:0;padding:0}
.exps li{padding:1.1rem 0;border-top:1px solid var(--line)}
.exps li:last-child{border-bottom:1px solid var(--line)}
.exp-head{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.25rem 1rem;align-items:baseline}
.exp-head h2{font-size:1rem;font-weight:600;overflow-wrap:anywhere}
.verdict{font-size:.85rem;font-weight:500;white-space:nowrap}
.verdict.worked{color:var(--ok)}
.verdict.worse{color:var(--down)}
.verdict.measuring,.verdict.no_change,.verdict.not_enough_before,.verdict.not_enough_after{color:var(--sub)}
.expect{color:var(--sub);margin-top:.3rem;overflow-wrap:anywhere}
.numbers{margin-top:.4rem;font-size:.92rem}
.numbers span,.when{color:var(--faint);font-size:.82rem}
.when{margin-top:.3rem}
.empty{margin:1rem 0}
`;
