/**
 * Locks the flow rule of the cross-page dedup (invariant 92).
 *
 * The owner's plan-only check of Nov 27 (run 20261127T130802Z-d8d37a) planned
 * "rejected registration with an already-used email" on /auth/login citing
 * R11 and R12, beside "rejected registration with an already-used email
 * address" on /auth/register citing R11. The overlap rule needs identical
 * rule sets, so both stayed, and the login copy cited a registration rule it
 * could not exercise.
 *   A. that exact pair, in the stored plan's order: the login copy is
 *      dropped, the register copy kept, the line names both pages and R12.
 *   B. the same pair in the other order: the copy on the carrying page is
 *      still the one kept.
 *   C. what stays apart: rule sets with no subset relation, names under
 *      0.75, a different category, a flow both pages carry, a flow neither
 *      page carries, two copies on the same page, no rules.
 *   D. identical rule sets still go to the overlap rule, unchanged.
 *   E. the stored plan's shape: 20 scenarios in, exactly one drop.
 * Pure; no browser, no model call.
 */
import { dedupeAcrossPages, crossPageBasisText, type PlannedScenario } from '../src/agent/planner.js';
import { flowsNamedBy, pageCarriesFlow } from '../src/agent/rule-scope.js';

let pass = 0;
let fail = 0;
const check = (label: string, ok: boolean, hint?: string): void => {
  if (ok) { pass++; console.log(`OK  ${label}`); }
  else { fail++; console.log(`FAIL ${label}${hint ? ': ' + hint : ''}`); }
};

const BASE = 'http://localhost:4200';
const LOGIN = `${BASE}/auth/login`;
const REGISTER = `${BASE}/auth/register`;
const FORGOT = `${BASE}/auth/forgot-password`;
const ON_LOGIN = 'rejected registration with an already-used email';
const ON_REGISTER = 'rejected registration with an already-used email address';
const sc = (name: string, pageUrl: string, ruleIds: string[], category: PlannedScenario['category'] = 'negative', feature = 'account'): PlannedScenario => ({
  feature, category, name, rationale: 'fails if the duplicate-email check stops rejecting', ruleIds, pageUrl,
});
const noTags = (): string | undefined => undefined;
const run = (existing: PlannedScenario[], incoming: PlannedScenario[], url: string) => dedupeAcrossPages(existing, incoming, { url }, noTags);

/* ─── helpers ────────────────────────────────────────────────────────────── */
{
  check('H1. the login copy\'s name names the registration form', flowsNamedBy(ON_LOGIN).some((f) => f.label === 'the registration form'), JSON.stringify(flowsNamedBy(ON_LOGIN)));
  check('H2. /auth/register carries it, /auth/login does not',
    pageCarriesFlow({ feature: 'registration' }, { url: REGISTER }) && !pageCarriesFlow({ feature: 'registration' }, { url: LOGIN }));
  const loginFlows = flowsNamedBy('logged in with valid credentials').map((f) => f.label);
  check('H3. a login name never names the registration form', !loginFlows.includes('the registration form'), JSON.stringify(loginFlows));
}

/* ─── A. the owner's pair, as planned (login page first) ─────────────────── */
{
  const r = run([sc(ON_LOGIN, LOGIN, ['R11', 'R12'])], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER);
  const d = r.dropped[0];
  check('A1. one drop', r.dropped.length === 1, JSON.stringify(r.dropped));
  check('A2. the login copy is the one dropped', d?.scenario.name === ON_LOGIN && d?.scenario.pageUrl === LOGIN);
  check('A3. the register copy is kept', r.existing.length === 0 && r.incoming.length === 1 && r.incoming[0]!.name === ON_REGISTER && r.incoming[0]!.pageUrl === REGISTER);
  check('A4. the basis is the flow rule', d?.basis.kind === 'flow');
  const text = d ? crossPageBasisText(d.basis) : '';
  console.log(`  A line: ${text}`);
  check('A5. the line names both rule sets, both pages, the overlap and the rule not carried over',
    text === 'same feature and category, rules R11, R12 against R11, names overlap 0.83, and both names name the registration form, which /auth/register carries and /auth/login does not; R12 not carried over', text);
  check('A6. the kept copy\'s rules are untouched (R12 is not moved onto it)', JSON.stringify(r.incoming[0]?.ruleIds) === '["R11"]');
}

/* ─── B. the other order (register page first) ───────────────────────────── */
{
  const r = run([sc(ON_REGISTER, REGISTER, ['R11'])], [sc(ON_LOGIN, LOGIN, ['R11', 'R12'])], LOGIN);
  check('B1. the incoming login copy is dropped, the earlier register copy kept',
    r.dropped.length === 1 && r.dropped[0]!.scenario.pageUrl === LOGIN && r.existing.length === 1 && r.existing[0]!.pageUrl === REGISTER && r.incoming.length === 0, JSON.stringify(r));
  const r2 = run([sc(ON_LOGIN, REGISTER, ['R11', 'R12'])], [sc(ON_REGISTER, LOGIN, ['R11'])], LOGIN);
  check('B2. the larger rule set on the carrying page is the one kept', r2.dropped.length === 1 && r2.dropped[0]!.scenario.pageUrl === LOGIN && r2.existing[0]?.pageUrl === REGISTER, JSON.stringify(r2.dropped));
}

/* ─── C. what stays apart ────────────────────────────────────────────────── */
{
  const apart = (label: string, r: ReturnType<typeof run>): void => check(label, r.dropped.length === 0, JSON.stringify(r.dropped.map((d) => crossPageBasisText(d.basis))));
  apart('C1. rule sets with no subset relation (R11, R12 against R11, R13)', run([sc(ON_LOGIN, LOGIN, ['R11', 'R12'])], [sc(ON_REGISTER, REGISTER, ['R11', 'R13'])], REGISTER));
  apart('C2. names under 0.75', run([sc('rejected registration with an empty first name', LOGIN, ['R11', 'R12'])], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER));
  apart('C3. a different category', run([sc(ON_LOGIN, LOGIN, ['R11', 'R12'], 'edge')], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER));
  apart('C4. a different feature', run([sc(ON_LOGIN, LOGIN, ['R11', 'R12'], 'negative', 'login')], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER));
  apart('C5. a flow both pages carry (two register paths)', run([sc(ON_LOGIN, `${BASE}/register`, ['R11', 'R12'])], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER));
  apart('C6. a flow neither page carries (login and forgot-password)', run([sc(ON_LOGIN, LOGIN, ['R11', 'R12'])], [sc(ON_REGISTER, FORGOT, ['R11'])], FORGOT));
  apart('C7. two copies on the same page (the flow rule compares other pages only)', run([], [sc(ON_LOGIN, LOGIN, ['R11', 'R12']), sc(ON_REGISTER, LOGIN, ['R11'])], LOGIN));
  apart('C8. one copy cites no rule', run([sc(ON_LOGIN, LOGIN, [])], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER));
  apart('C9. names that name no flow ("rejected a duplicate entry" pair)', run([sc('rejected a duplicate entry with a used value', LOGIN, ['R11', 'R12'])], [sc('rejected a duplicate entry with a used value again', REGISTER, ['R11'])], REGISTER));
}

/* ─── D. identical rule sets: the overlap rule, unchanged ───────────────── */
{
  const r = run([sc(ON_LOGIN, LOGIN, ['R11'])], [sc(ON_REGISTER, REGISTER, ['R11'])], REGISTER);
  check('D1. identical rule sets read the overlap basis, as before invariant 92',
    r.dropped.length === 1 && r.dropped[0]!.basis.kind === 'overlap' && crossPageBasisText(r.dropped[0]!.basis) === 'same feature, category and rules R11, names overlap 0.83', JSON.stringify(r.dropped));
}

/* ─── E. the stored plan's shape (run d8d37a, 20 scenarios) ──────────────── */
{
  const plan: PlannedScenario[] = [
    sc('displayed hand tools with name, image, and price', `${BASE}/category/hand-tools`, [], 'happy', 'catalogue'),
    sc('sorted products by price low to high and prices ascended', `${BASE}/category/hand-tools`, ['R4'], 'happy', 'catalogue'),
    sc('filtered by subcategory Hammer and only hammers remained', `${BASE}/category/hand-tools`, ['R3'], 'happy', 'catalogue'),
    { ...sc('added product to cart from detail page and cart count increased in header', `${BASE}/category/hand-tools`, ['R6'], 'happy', 'cart'), reachedBy: { pageUrl: `${BASE}/product/01M7PY7Q94W7A9S7RPZ0WAYWV8` } } as PlannedScenario,
    { ...sc('added item to cart, opened cart, changed quantity, and line total updated', `${BASE}/category/hand-tools`, ['R7', 'R8'], 'happy', 'cart'), reachedBy: { pageUrl: `${BASE}/checkout` } } as PlannedScenario,
    { ...sc('added item to cart, opened cart, and item row displayed with quantity and line total', `${BASE}/category/hand-tools`, ['R7'], 'happy', 'cart'), reachedBy: { pageUrl: `${BASE}/checkout` } } as PlannedScenario,
    { ...sc('removed product from cart and row disappeared with total recalculated', `${BASE}/category/hand-tools`, ['R9'], 'happy', 'cart'), reachedBy: { pageUrl: `${BASE}/checkout` } } as PlannedScenario,
    sc('submitted contact form with valid email and non-empty message', `${BASE}/contact`, [], 'happy', 'contact'),
    sc('rejected submission when message field is empty', `${BASE}/contact`, ['R13'], 'negative', 'contact'),
    sc('rejected an email address without an @ sign', `${BASE}/contact`, ['R14'], 'negative', 'contact'),
    sc('logged in with valid credentials', LOGIN, [], 'happy'),
    sc('rejected a wrong password', LOGIN, ['R10']),
    sc(ON_LOGIN, LOGIN, ['R11', 'R12']),
    sc('completed registration with all required fields filled', REGISTER, [], 'happy'),
    sc(ON_REGISTER, REGISTER, ['R11']),
    sc('rejected registration with an empty first name field', REGISTER, ['R12']),
    sc('rejected an empty email field', FORGOT, []),
    sc('displayed products with name, image, and price on the home page', `${BASE}/`, ['R1'], 'happy', 'catalogue'),
    sc('searched for "hammer" and only products with "hammer" in the name appeared', `${BASE}/`, ['R2'], 'happy', 'catalogue'),
    sc('opened a product detail page and verified the name and price matched the listing', `${BASE}/category/hand-tools`, ['R5'], 'happy', 'catalogue'),
  ];
  const order: string[] = [];
  for (const s of plan) if (!order.includes(s.pageUrl!)) order.push(s.pageUrl!);
  let combined: PlannedScenario[] = [];
  const drops: string[] = [];
  for (const url of order) {
    const r = run(combined, plan.filter((s) => s.pageUrl === url), url);
    drops.push(...r.dropped.map((d) => d.scenario.name));
    combined = [...r.existing, ...r.incoming];
  }
  check('E1. 20 in, 19 out, the one drop is the login copy', plan.length === 20 && combined.length === 19 && drops.length === 1 && drops[0] === ON_LOGIN, JSON.stringify(drops));
  const cited = new Set(combined.flatMap((s) => s.ruleIds ?? []));
  check('E2. all 14 rules are still cited (R12 by the empty first name test)', cited.size === 14 && combined.some((s) => s.name === 'rejected registration with an empty first name field' && s.ruleIds?.includes('R12')), [...cited].join(','));
}

console.log(`\n${pass}/${pass + fail} checks passed.`);
if (fail > 0) process.exit(1);
console.log('OK: a registration test planned on the login page beside its copy on the register page is dropped; the copy on the page that carries the flow is kept; everything else stays apart.');
