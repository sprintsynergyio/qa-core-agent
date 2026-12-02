/**
 * Locks RULE 11 (invariant 93): a negative's failure check names one element.
 *
 * Run 11 (20261202T131112Z-535b25) shipped "rejected submission when message
 * field was empty and showed validation message" with a toBeVisible on
 * [data-test='message-help'], .alert, .invalid-feedback, [data-test*='error'].
 * A selector list passes when any one part matches, and the site's success
 * message is "alert alert-success", so the test would pass if the site
 * accepted an empty message (owner's console check, Dec 2).
 *   A. The rule on its own: a list, a bare .alert and a nameless alert role
 *      are refused in a negative or edge scenario; a test id, .alert-danger,
 *      a named alert role, a happy scenario, an absence and a comma inside
 *      quotes or :has() are not.
 *   B. Run 11's three recorded contact scenarios through the gate: only the
 *      empty-message negative is rejected, under RULE 11.
 *   C. The tool on a fixture contact page that accepts an empty message
 *      (the regression): the run 11 assertion is refused before any probe
 *      with nothing recorded; the one-element check is recorded on a page
 *      that rejects, and fails on the page that accepts; a happy scenario
 *      may still check a nameless alert.
 * No network beyond 127.0.0.1, no model call.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { createContext, runTool } from '../src/agent/tools.js';
import { installEvalShim } from '../src/agent/eval-shim.js';
import { looseFailureCheckReason, selectorListParts, runGate, gateRuleLabel, gateBrokenReason } from '../src/agent/gate.js';
import type { Assertion, Scenario } from '../src/agent/trace.js';

let pass = 0;
let fail = 0;
const check = (label: string, ok: boolean, hint?: string): void => {
  if (ok) { pass++; console.log(`OK  ${label}`); } else { fail++; console.log(`FAIL ${label}${hint ? ': ' + hint : ''}`); }
};

const RUN11_CSS = "[data-test='message-help'], .alert, .invalid-feedback, [data-test*='error']";
const vis = (arg: string): Assertion => ({ type: 'toBeVisible', target: { level: 'css', arg, intent: 'error' } } as Assertion);
const refused = (a: Assertion, cat: Scenario['category']): boolean => looseFailureCheckReason(a, cat) !== null;

/* ─── A. the rule on its own ─────────────────────────────────────────────── */
check('A1. run 11 list refused in a negative', refused(vis(RUN11_CSS), 'negative'));
check('A2. the reason names every alternative', (looseFailureCheckReason(vis(RUN11_CSS), 'negative') ?? '').includes("[data-test='message-help'] | .alert | .invalid-feedback | [data-test*='error']"));
check('A3. a bare .alert refused, in a negative and an edge', refused(vis('.alert'), 'negative') && refused(vis('div.alert.mt-3'), 'edge') && refused(vis('.form .alert'), 'negative'));
check('A4. a nameless alert role refused', refused({ type: 'toBeVisible', target: { level: 'role', arg: { role: 'alert' }, intent: '' } } as Assertion, 'negative'));
check('A5. toHaveCount of at least 1 on a list refused', refused({ type: 'toHaveCount', target: { level: 'css', arg: '.a, .b', intent: '' }, count: 1, atLeast: true } as Assertion, 'negative'));
check('A6. one element is allowed: a test id, .alert-danger, .alert.alert-danger, a named alert role',
  !refused(vis("[data-test='email-error']"), 'negative') && !refused(vis('.alert-danger'), 'negative') && !refused(vis('.alert.alert-danger'), 'negative')
  && !refused({ type: 'toBeVisible', target: { level: 'role', arg: { role: 'alert', name: 'Message is required' }, intent: '' } } as Assertion, 'negative'));
check('A7. a happy or a11y scenario is not judged', !refused(vis(RUN11_CSS), 'happy') && !refused(vis('.alert'), 'a11y'));
check('A8. an absence is not judged (toBeHidden, count 0)', !refused({ type: 'toBeHidden', target: { level: 'css', arg: '.alert', intent: '' } } as Assertion, 'negative') && !refused({ type: 'toHaveCount', target: { level: 'css', arg: '.a, .b', intent: '' }, count: 0 } as Assertion, 'negative'));
check('A9. a text check is not judged (its text tells success from failure)', !refused({ type: 'toHaveText', target: { level: 'css', arg: '.alert', intent: '' }, text: 'Message is required' } as Assertion, 'negative'));
check('A10. a comma inside quotes, brackets or :has() is not a list', selectorListParts("[aria-label='a, b'], b:has(c, d), e").length === 3 && !refused(vis("a:has-text('x, y')"), 'negative') && !refused(vis("[aria-label='a, b']"), 'negative'));
check('A11. .alert in an ancestor only is not the checked element', !refused(vis('.alert .icon'), 'negative'));
check('A12. the gate label and drop reason', gateRuleLabel(11) === 'RULE 11 (failure check also matches success)' && gateBrokenReason(11) === 'failure check also matches the success message');

/* ─── B. run 11's recordings through the gate ────────────────────────────── */
{
  const fx = JSON.parse(readFileSync(new URL('./lib/run-535b25-contact.json', import.meta.url), 'utf8')) as { scenarios: Scenario[] };
  const by = (prefix: string) => fx.scenarios.find((s) => s.name.startsWith(prefix))!;
  const empty = runGate(structuredClone(by('rejected submission when message field was empty')));
  const r14 = runGate(structuredClone(by('rejected an email address without an @ sign')));
  const happy = runGate(structuredClone(by('submitted contact form')));
  check('B1. three recorded contact scenarios in the fixture', fx.scenarios.length === 3, String(fx.scenarios.length));
  check('B2. the empty-message negative is rejected under RULE 11', empty.violations.length === 1 && empty.violations[0]!.rule === 11, JSON.stringify(empty.violations));
  check('B3. the R14 negative (a test id) passes the gate', r14.violations.length === 0, JSON.stringify(r14.violations));
  check('B4. the happy submit (a nameless alert role in a happy scenario) passes the gate', happy.violations.length === 0, JSON.stringify(happy.violations));
}

/* ─── C. the tool on a fixture contact page ──────────────────────────────── */
// /accepts: the regression, an empty message is accepted and the success
// alert shows. /rejects: the site as it should be, an error under the field.
const page = (accepts: boolean): string => `<!doctype html><html><body><main>
<form onsubmit="event.preventDefault(); var m=document.getElementById('m').value; ${accepts ? "document.getElementById('ok').hidden=false;" : "if(!m){document.getElementById('err').hidden=false;}else{document.getElementById('ok').hidden=false;}"}">
<label for="m">Message</label><textarea id="m" data-test="message"></textarea>
<div id="err" data-test="message-error" class="alert alert-danger" role="alert" hidden>Message is required</div>
<input type="submit" data-test="contact-submit" value="Send">
</form>
<div id="ok" class="alert alert-success mt-3" role="alert" hidden>Thanks for your message! We will contact you shortly.</div>
</main></body></html>`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page((req.url ?? '').startsWith('/accepts')));
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ headless: true });
try {
  const open = async (path: string, name: string, category: Scenario['category']) => {
    const bctx = await browser.newContext();
    await installEvalShim(bctx);
    const p = await bctx.newPage();
    const ctx = createContext(p, 40);
    await runTool(ctx, { name: 'begin_scenario', input: { name, category, feature: 'contact' } });
    await runTool(ctx, { name: 'navigate', input: { url: `${base}${path}` } });
    await runTool(ctx, { name: 'click', input: { intent: 'contact submit', testid: 'contact-submit' } });
    return { ctx, bctx };
  };
  const NAME = 'rejected submission when message field was empty and showed validation message';
  {
    const { ctx, bctx } = await open('/accepts', NAME, 'negative');
    const before = ctx.current!.steps.length;
    const t0 = Date.now();
    const list = await runTool(ctx, { name: 'assert', input: { type: 'toBeVisible', intent: 'message validation error', css: RUN11_CSS, timeout: 10000 } });
    check('C1. the run 11 assertion is refused under RULE 11 on the page that accepts', !list.ok && String(list.error).startsWith('RULE 11 (failure check also matches success) rejected this assertion:'), JSON.stringify(list));
    check('C2. refused before any probe, nothing recorded', Date.now() - t0 < 2000 && ctx.current!.steps.length === before);
    const bare = await runTool(ctx, { name: 'assert', input: { type: 'toBeVisible', intent: 'error alert', css: '.alert', timeout: 10000 } });
    const role = await runTool(ctx, { name: 'assert', input: { type: 'toBeVisible', intent: 'error alert', role: 'alert', timeout: 10000 } });
    check('C3. a bare .alert and a nameless alert role are refused the same way', !bare.ok && String(bare.error).includes('RULE 11') && !role.ok && String(role.error).includes('RULE 11'), JSON.stringify([bare, role]));
    const one = await runTool(ctx, { name: 'assert', input: { type: 'toBeVisible', intent: 'message error', testid: 'message-error', timeout: 1500 } });
    check('C4. the one-element check FAILS on the page that accepts an empty message (it catches the regression)', !one.ok && !String(one.error).includes('RULE 11'), JSON.stringify(one).slice(0, 200));
    await bctx.close();
  }
  {
    const { ctx, bctx } = await open('/rejects', NAME, 'negative');
    const one = await runTool(ctx, { name: 'assert', input: { type: 'toBeVisible', intent: 'message error', testid: 'message-error', timeout: 5000 } });
    check('C5. the one-element check is recorded on the page that rejects', one.ok && ctx.current!.steps.some((s) => s.kind === 'assert'), JSON.stringify(one));
    const end = await runTool(ctx, { name: 'end_scenario', input: {} });
    check('C6. end_scenario accepts it', end.ok, JSON.stringify(end).slice(0, 300));
    await bctx.close();
  }
  {
    const bctx = await browser.newContext();
    await installEvalShim(bctx);
    const p = await bctx.newPage();
    const ctx = createContext(p, 40);
    await runTool(ctx, { name: 'begin_scenario', input: { name: 'submitted contact form with a message', category: 'happy', feature: 'contact' } });
    await runTool(ctx, { name: 'navigate', input: { url: `${base}/rejects` } });
    await runTool(ctx, { name: 'fill', input: { intent: 'message', testid: 'message', value: 'Hello there' } });
    await runTool(ctx, { name: 'click', input: { intent: 'contact submit', testid: 'contact-submit' } });
    const role = await runTool(ctx, { name: 'assert', input: { type: 'toBeVisible', intent: 'success alert', css: '.alert-success', timeout: 5000 } });
    check('C7. a happy scenario is not judged by RULE 11', role.ok, JSON.stringify(role));
    await bctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${pass}/${pass + fail} checks passed.`);
if (fail > 0) process.exit(1);
console.log("OK: RULE 11: a negative's presence check on a selector list, a bare .alert or a nameless alert role is refused at the tool and the gate; run 11's empty-message test is the one rejected; the one-element check catches a page that accepts an empty message.");
