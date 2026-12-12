/** Plain-text and HTML renderings of results, errors, and the home page. */
import type { Computation, ComputeError } from '../core';

export const EXAMPLES: ReadonlyArray<readonly [expression: string, meaning: string]> = [
  ['today+90d', '90 days from today'],
  ['2027-03-01-45bd?cal=us', '45 US business days before March 1'],
  ['today..2027-06-30', 'time until a date'],
  ['next-friday@America/Phoenix', 'next Friday in Phoenix'],
  ['2026-12-11T09:00@America/Phoenix?in=Europe/Berlin', 'convert a time between zones'],
  ['now+36h', '36 hours from now, in UTC'],
];

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The expression with a caret under the failing position. */
export function errorExcerpt(expression: string, error: ComputeError): string {
  if (error.position === undefined) return expression;
  return `${expression}\n${' '.repeat(error.position)}^`;
}

export function renderErrorText(expression: string, error: ComputeError): string {
  return `error: ${error.message}\n\n${errorExcerpt(expression, error)}\n`;
}

export function renderUsageText(origin: string): string {
  const width = Math.max(...EXAMPLES.map(([expression]) => expression.length));
  const lines = EXAMPLES.map(([expression, meaning]) => `  ${origin}/${expression.padEnd(width)}  ${meaning}`);
  return [
    'compute.date - date math as a URL',
    '',
    ...lines,
    '',
    'Plain text by default, JSON with "Accept: application/json" or ?format=json.',
    `MCP endpoint: ${origin}/mcp`,
    '',
  ].join('\n');
}

function details(result: Computation): Array<readonly [label: string, value: string]> {
  switch (result.kind) {
    case 'date':
      return [
        ['Weekday', result.weekday],
        ['ISO week', result.isoWeek],
        ['Day of year', String(result.dayOfYear)],
        ['Business day', result.holiday ?? (result.businessDay ? 'yes' : 'no')],
        ['Zone', result.zone],
      ];
    case 'dateTime':
      return [
        ['Weekday', result.weekday],
        ['UTC', result.utc],
        ['Unix time', String(result.epochSeconds)],
        ['Zone', result.zone],
      ];
    case 'duration':
      return [
        ['From', result.start],
        ['To', result.end],
        ['Total days', String(Math.round(result.totalDays * 1000) / 1000)],
        ...(result.businessDays === null ? [] : [['Business days', String(result.businessDays)] as const]),
        ['ISO 8601', result.value],
      ];
  }
}

const STYLE = `
:root { color-scheme: light dark; --ink: #16181d; --muted: #6b7280; --line: #e5e7eb; --paper: #fbfbf9; --accent: #b4530a; }
@media (prefers-color-scheme: dark) { :root { --ink: #e8e6e1; --muted: #9a9890; --line: #2c2d31; --paper: #131416; --accent: #f0a55a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
main { max-width: 44rem; margin: 0 auto; padding: 12vh 1.5rem 4rem; }
a { color: inherit; text-decoration-color: var(--line); text-underline-offset: 0.2em; }
a:hover { text-decoration-color: var(--accent); }
.brand { color: var(--muted); text-decoration: none; }
.brand b { color: var(--accent); font-weight: inherit; }
form { margin: 1.5rem 0 0; display: flex; border-bottom: 1px solid var(--ink); }
form span { color: var(--muted); padding: 0.5rem 0; }
input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: inherit; font: inherit; padding: 0.5rem 0; }
h1 { font-size: clamp(1.75rem, 7vw, 3rem); line-height: 1.15; margin: 3rem 0 0.25rem; font-weight: 600; overflow-wrap: anywhere; }
.sub { color: var(--muted); margin: 0 0 2rem; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.4rem 1.5rem; margin: 0; padding-top: 1.25rem; border-top: 1px solid var(--line); }
dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
pre { margin: 2rem 0 0; padding: 1rem; border: 1px solid var(--line); overflow-x: auto; color: var(--accent); }
ul { list-style: none; padding: 0; margin: 2.5rem 0 0; }
li { display: flex; flex-wrap: wrap; gap: 0 1.5rem; padding: 0.45rem 0; border-top: 1px solid var(--line); }
li span { color: var(--muted); margin-left: auto; }
footer { margin-top: 3rem; color: var(--muted); font-size: 0.875rem; }
`;

function page(title: string, expression: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="Date math as a URL: add days, count business days, convert time zones. For people, curl, and AI agents.">
<style>${STYLE}</style>
</head>
<body>
<main>
<a class="brand" href="/">compute<b>.</b>date</a>
<form action="/" autocomplete="off">
<span>/</span><input name="q" value="${escapeHtml(expression)}" placeholder="today+90d" aria-label="Date expression" autocapitalize="off" spellcheck="false" autofocus>
</form>
${body}
<footer>Plain text for <a href="/today+90d?format=text">curl</a>, <a href="/today+90d?format=json">JSON</a> for code, <code>/mcp</code> for agents.</footer>
</main>
</body>
</html>
`;
}

function exampleList(): string {
  const items = EXAMPLES.map(
    ([expression, meaning]) =>
      `<li><a href="/${escapeHtml(expression)}">/${escapeHtml(expression)}</a><span>${escapeHtml(meaning)}</span></li>`,
  );
  return `<ul>${items.join('')}</ul>`;
}

export function renderHomePage(): string {
  return page('compute.date - date math as a URL', '', exampleList());
}

export function renderResultPage(result: Computation, query: string): string {
  const rows = details(result)
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('');
  const headline = result.kind === 'duration' ? result.humanized : result.value;
  const body = `<h1>${escapeHtml(headline)}</h1>
<p class="sub">${escapeHtml(result.expression)}</p>
<dl>${rows}</dl>`;
  return page(`${headline} - compute.date`, result.expression + query, body);
}

export function renderErrorPage(expression: string, error: ComputeError): string {
  const body = `<h1>${escapeHtml(error.message)}</h1>
<pre>${escapeHtml(errorExcerpt(expression, error))}</pre>
${exampleList()}`;
  return page('Error - compute.date', expression, body);
}
