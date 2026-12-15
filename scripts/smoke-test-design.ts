/**
 * Locks the test design command (invariant 94), with no model call and no
 * network: a scripted client stands in for the model, temp folders for
 * output/.
 *
 *   A. Rule ids the model echoes are normalized, never matched by exact
 *      string (standing rule 1).
 *   B. The design is assembled by the code: ids, order, question ids, the
 *      citation of an unknown rule dropped and said, an unwritable case not
 *      written and said, the cap on end-to-end flows.
 *   C. Coverage is counted by the code: only a requirement case covers a
 *      rule; an edge case and a flow never do; a rule left without a case
 *      gets ONE follow-up call, never a loop; a rule with only a question
 *      reads "open question Qn".
 *   D. A failure never looks like a design (standing rule 2): two unusable
 *      answers, an answer cut off at the token cap, a billing stop, an
 *      unpriced model and the cost ceiling all throw, with what was spent.
 *   E. Every call is priced by the model it called (invariant 74).
 *   F. Templates: the shipped one renders; a custom layout renders its own
 *      columns in its own order; a layout that hides the questions, the
 *      uncovered rules, or a column a case must show is refused at load.
 *   G. The whole command in a temp project: refusals come before any spend,
 *      the three files are written together, the folder is not a run for
 *      the indexer, the map cache is shared and reused, the cost line adds
 *      up, the test account's values never reach the disk, a stop writes
 *      nothing.
 *   H. The explore pipeline is not touched: the stage is no explore stage
 *      and its model setting cannot refuse an explore run.
 *   I. The real CLI, run as a child process against the local fake API:
 *      exit codes, the printed lines, the files, no call on a refusal.
 *   J. What a citation is worth and what a case may state (the Dec 15 live
 *      check, design 20261215T144947Z-c62da4): a case that shows the system
 *      accepting does not check a rule that states a refusal, so the
 *      citation is dropped and said and the rule is asked for again; the
 *      model's outcome word is normalized; a number no rule, assumption,
 *      step or data of the case holds is named in a note; assumptions are a
 *      list and the code writes none of its own; the prompts carry the
 *      assumption rule word for word, the outcome rule and the journey rule.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type Anthropic from '@anthropic-ai/sdk';
import { costOf, UnknownModelError } from '../src/agent/pricing.js';
import { EXPLORE_STAGES, exploreStageModels, stageModel, unknownModelRefusal, STAGE_MODELS } from '../src/agent/stage-models.js';
import { CREDENTIAL_REDACTION } from '../src/agent/credential-leak.js';
import { listRunDirs, RUN_ID_RE } from '../src/agent/output-layout.js';
import { cachedMapPath, srsContentHash, type RequirementsMap } from '../src/agent/requirements.js';
import {
  buildTestDesign, casePrefixes, designSummaryLine, designSummaryText, normalizeRuleId, outcomeOf, parseDesignObject, statesRefusal, unstatedNumbers, TestDesignError,
  ASSUMPTION_RULE, DESIGN_MAX_TOKENS, END_TO_END, END_TO_END_CAP, FEATURE_SYSTEM, JOURNEY_RULE, OUTCOME_RULE, OVERVIEW_SYSTEM, type TestDesign,
} from '../src/agent/test-design.js';
import {
  loadTemplate, renderTestCases, renderTestPlan, renderTraceability, templateFrom, TemplateError, caseNotes,
  ALL_RULES_COVERED, EDGE_LABEL, NO_QUESTIONS, NONE_STATED, REQUIRED_CASE_FIELDS, type RenderContext,
} from '../src/agent/test-design-template.js';
import { designCeiling, designCostLine, projectNameSlug, runTestDesign, titleFromFile, DEFAULT_DESIGN_CEILING_USD, DESIGN_DIR, TEST_CASES_FILE, TEST_DESIGN_JSON, TEST_PLAN_FILE } from '../src/agent/test-design-run.js';
import { TOOL_SCHEMAS } from '../src/mcp/tools.js';
import { startFakeAnthropic } from './lib/fake-anthropic.js';

let pass = 0;
let fail = 0;
const check = (label: string, ok: boolean, hint?: string): void => {
  if (ok) { pass++; console.log(`OK  ${label}`); }
  else { fail++; console.log(`FAIL ${label}${hint ? ': ' + hint : ''}`); }
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-core-design-'));

/* ─── the fixture map: three features with rules, one without ─── */
const MAP: RequirementsMap = {
  features: [
    { name: 'login', description: 'Sign in with email and password.', rules: [
      { id: 'R1', text: 'The password must be at least 8 characters.', type: 'validation' },
      { id: 'R2', text: 'After a successful login the user lands on the dashboard.', type: 'navigation' },
      { id: 'R3', text: 'Only admins may open the settings page.', type: 'permission' },
    ] },
    { name: 'cart', description: 'The shopping cart.', rules: [
      { id: 'R4', text: 'Adding an item raises the cart badge by one.', type: 'behavior' },
      { id: 'R5', text: 'The quantity must be between 1 and 10.', type: 'validation' },
    ] },
    { name: 'user-registration', description: 'Create an account.', rules: [
      { id: 'R6', text: 'The email field is required.', type: 'validation' },
    ] },
    { name: 'footer', description: 'Links at the bottom.', rules: [] },
  ],
  roles: ['admin'],
  truncated: false,
};

const USAGE = { input_tokens: 1200, output_tokens: 800, cache_creation_input_tokens: 300, cache_read_input_tokens: 500 };
type Params = Anthropic.MessageCreateParamsNonStreaming;
interface Scripted { text?: string; stop?: string; error?: Error }
interface Fake {
  client: { messages: { create: (p: Params) => Promise<Anthropic.Message> } };
  calls: Array<{ kind: 'feature' | 'overview'; feature: string; followUp: boolean; model: string; system: string[]; user: string; maxTokens: number }>;
}

/** A scripted client: answers by feature and call number; "overview" for the overview call. */
function fake(script: Record<string, Scripted[]>): Fake {
  const calls: Fake['calls'] = [];
  const seen: Record<string, number> = {};
  const create = async (p: Params): Promise<Anthropic.Message> => {
    const system = (p.system as Array<{ text: string }>).map((b) => b.text);
    const user = String((p.messages[0] as { content: unknown }).content);
    const kind = system[0] === OVERVIEW_SYSTEM ? 'overview' : 'feature';
    const feature = kind === 'overview' ? 'overview' : (user.match(/feature "([^"]+)"/)?.[1] ?? '?');
    calls.push({ kind, feature, followUp: /have no test case and no question yet/.test(user), model: p.model, system, user, maxTokens: p.max_tokens });
    const n = (seen[feature] = (seen[feature] ?? 0) + 1);
    const s = script[feature]?.[n - 1];
    if (!s) throw new Error(`fixture: no scripted answer ${n} for ${feature}`);
    if (s.error) throw s.error;
    return { id: 'msg', type: 'message', role: 'assistant', model: p.model, content: [{ type: 'text', text: s.text ?? '' }], stop_reason: s.stop ?? 'end_turn', stop_sequence: null, usage: USAGE } as unknown as Anthropic.Message;
  };
  return { client: { messages: { create } }, calls };
}

const kase = (o: Record<string, unknown>): Record<string, unknown> => ({ scenario: 'a scenario', prerequisites: [], steps: ['Open the **Login** page'], expected: ['Step 1: the page is shown'], rules: [], kind: 'requirement', risk: 'medium', assumptions: [], questions: [], testData: null, ...o });

const LOGIN = JSON.stringify({
  questions: [
    { rule: 'r3', question: 'Which roles count as admin?' },
    { rule: 'R99', question: 'What is the session length?' },
  ],
  cases: [
    kase({ scenario: 'A 7 character password is rejected', rules: ['Rule 1'], risk: 'medium', steps: ['1. Open the **Login** page', '2. Type a 7 character password'], expected: ['Step 2: the password is rejected'] }),
    kase({ scenario: 'A valid login lands on the dashboard', rules: ['[R2]'], risk: 'high' }),
    kase({ scenario: 'A password of exactly 8 characters | boundary', rules: ['R1'], kind: 'edge', risk: 'high' }),
    kase({ scenario: 'A non-admin cannot open settings', rules: ['R3.'], risk: 'high', assumption: 'admin means the role named admin', questions: ['q1'] }),
    kase({ scenario: 'A case with no steps', rules: ['R1'], steps: [] }),
    kase({ scenario: 'A case citing a rule that does not exist', rules: ['R77'], risk: 'low' }),
    kase({ scenario: 'A case pointing at a question that does not exist', rules: ['R2'], risk: 'low', questions: [9] }),
  ],
});
const CART_FIRST = JSON.stringify({
  questions: [{ rule: null, question: 'Is the cart kept after sign out?' }],
  cases: [kase({ scenario: 'Adding an item raises the badge', rules: [4], risk: 'high' })],
});
const CART_FOLLOW = '```json\n' + JSON.stringify({
  questions: [{ rule: 5, question: 'Is 10 itself allowed?' }],
  cases: [kase({ scenario: 'A quantity of 11 is rejected', rules: ['r-5'], risk: 'medium', questions: [1], testData: 'quantity 11' })],
}) + '\n```';
const REG_BAD = 'I think the best approach is to test the email field first.';
const REG_GOOD = 'Here is the design:\n' + JSON.stringify({
  questions: [{ rule: 'R6', question: 'Which message is shown for an empty email?' }],
  cases: [kase({ scenario: 'An email of 300 characters', rules: ['R6'], kind: 'edge', risk: 'low' })],
});
const flow = (n: number, o: Record<string, unknown> = {}): Record<string, unknown> => kase({ scenario: `Flow ${n}: register, sign in and add to the cart`, rules: ['R6', 'R2', 'R4'], kind: 'flow', risk: 'high', ...o });
const OVERVIEW = JSON.stringify({
  description: 'A shop with sign in, registration and a cart.   The tests cover the stated rules of each.',
  riskOrder: ['Cart', 'user_registration', 'checkout-that-does-not-exist', 'cart'],
  outOfScope: [],
  prerequisites: ['- An admin account', '2. A product in stock'],
  testData: ['Needed: an admin account'],
  endToEnd: [flow(1), flow(2, { steps: [] }), flow(3), flow(4), flow(5), flow(6)],
});
const SCRIPT = (): Record<string, Scripted[]> => ({
  login: [{ text: LOGIN }],
  cart: [{ text: CART_FIRST }, { text: CART_FOLLOW }],
  'user-registration': [{ text: REG_BAD }, { text: REG_GOOD }],
  overview: [{ text: OVERVIEW }],
});

/* ─── A. rule ids are normalized, never matched by exact string ─── */
{
  const same = ['R3', 'r3', ' R3 ', 'R-3', 'R_3', 'Rule 3', 'rule 3', '[R3]', '(R3)', 'R3.', 'R3)', 'R03', '3', 3];
  check('A1. every form of rule 3 the model may echo is R3', same.every((v) => normalizeRuleId(v) === 'R3'), same.map((v) => `${JSON.stringify(v)}=${normalizeRuleId(v)}`).join(' '));
  const none = ['', 'R', 'login', 'R3a', 'R3 and R4', 'Q3', null, undefined, 0, -1, 2.5, {}, ['R3']];
  check('A2. anything else is no rule (never a guess)', none.every((v) => normalizeRuleId(v) === null), none.map((v) => `${JSON.stringify(v)}=${normalizeRuleId(v)}`).join(' '));
  check('A3. a fenced answer and an answer inside prose both parse; an answer with no object throws', typeof parseDesignObject('```json\n{"a":1}\n```').a === 'number' && typeof parseDesignObject('Sure.\n{"a":1}\nDone.').a === 'number' && (() => { try { parseDesignObject('no json here'); return false; } catch { return true; } })());
  check('A4. a path-like backslash the model wrote inside a string does not lose the whole answer', (parseDesignObject('{"q":"the pattern \\d+ is used"}').q as string).includes('d+'));
}

/* ─── B, C, E. one whole build ─── */
const f = fake(SCRIPT());
const lines: string[] = [];
const built = await buildTestDesign({ map: MAP, client: f.client, onLine: (l) => lines.push(l) });
const d: TestDesign = built.design;
const byScenario = (s: string) => d.cases.find((c) => c.scenario.startsWith(s));
{
  check('B1. six calls: login 1, cart 2 (one follow-up), registration 2 (one retry), overview 1', f.calls.length === 6 && f.calls.map((c) => `${c.feature}${c.followUp ? '+' : ''}`).join(',') === 'login,cart,cart+,user-registration,user-registration,overview', f.calls.map((c) => `${c.feature}${c.followUp ? '+' : ''}`).join(','));
  check('B2. the feature with no rule gets no call and a note', !f.calls.some((c) => c.feature === 'footer') && d.warnings.some((w) => w.includes('feature "footer" states no rule')));
  check('B3. every call carries the same requirements block as the cached second system block, and the token cap', f.calls.every((c) => c.system.length === 2 && c.system[1] === f.calls[0]!.system[1] && c.system[1]!.includes('R6 [validation] The email field is required.') && c.maxTokens === DESIGN_MAX_TOKENS));
  check('B4. sections follow the model\'s risk order where it names a designed feature, each once, unknown names ignored, the rest in map order', JSON.stringify(d.overview.scope.map((s) => s.feature)) === '["cart","user-registration","login"]', JSON.stringify(d.overview.scope.map((s) => s.feature)));
  check('B5. ids are assigned by the code: a prefix per feature and a number, unique', JSON.stringify(d.cases.map((c) => c.id)) === '["CAR1","CAR2","UR1","LOG1","LOG2","LOG3","LOG4","LOG5","LOG6","E2E1","E2E2","E2E3","E2E4"]' && new Set(d.cases.map((c) => c.id)).size === d.cases.length, JSON.stringify(d.cases.map((c) => c.id)));
  const login = d.cases.filter((c) => c.feature === 'login').map((c) => `${c.risk}/${c.kind}`);
  check('B6. inside a section: highest risk first, a requirement case before an edge case of the same risk', JSON.stringify(login) === '["high/requirement","high/requirement","high/edge","medium/requirement","low/requirement","low/edge"]', JSON.stringify(login));
  check('B7. "Rule 1", "[R2]", "R3.", 4 and "r-5" are cited as R1, R2, R3, R4, R5', byScenario('A 7 character')!.ruleIds.join() === 'R1' && byScenario('A valid login')!.ruleIds.join() === 'R2' && byScenario('A non-admin')!.ruleIds.join() === 'R3' && byScenario('Adding an item')!.ruleIds.join() === 'R4' && byScenario('A quantity of 11')!.ruleIds.join() === 'R5');
  const ghost = byScenario('A case citing a rule that does not exist')!;
  check('B8. a citation of a rule the map does not hold is dropped and said, and the case becomes an edge case', ghost.ruleIds.length === 0 && ghost.kind === 'edge' && d.warnings.some((w) => w.includes('cited "R77"') && w.includes('dropped')) && d.warnings.some((w) => w.includes('cites no rule of the requirements map')));
  check('B9. a case with no steps is not written, and the design says so', !byScenario('A case with no steps') && d.warnings.some((w) => w.includes('"A case with no steps" has 0 step(s)')));
  check('B10. questions get Q ids in document order; a question naming an unknown rule is filed under its feature and said', JSON.stringify(d.questions.map((q) => `${q.id}:${q.feature}:${q.ruleId ?? '-'}`)) === '["Q1:cart:-","Q2:cart:R5","Q3:user-registration:R6","Q4:login:R3","Q5:login:-"]' && d.warnings.some((w) => w.includes('named "R99"')), JSON.stringify(d.questions.map((q) => `${q.id}:${q.feature}:${q.ruleId ?? '-'}`)));
  check('B11. a case points at its question by position: "q1" in the login answer is Q4', byScenario('A non-admin')!.questionIds.join() === 'Q4' && JSON.stringify(byScenario('A non-admin')!.assumptions) === '["admin means the role named admin"]');
  check('B12. a position in a follow-up answer counts past the first answer\'s questions: [1] there is Q2, and with no assumption written the case carries none: the code writes no assumption of its own', byScenario('A quantity of 11')!.questionIds.join() === 'Q2' && byScenario('A quantity of 11')!.assumptions.length === 0 && !JSON.stringify(d).includes('depends on the answer'));
  check('B13. a pointer at a question the answer does not hold is dropped and said', byScenario('A case pointing')!.questionIds.length === 0 && d.warnings.some((w) => w.includes('pointed at question 9')));
  check(`B14. end-to-end flows: at most ${END_TO_END_CAP} kept and said, an unwritable one not written, kind flow, last`, d.cases.filter((c) => c.feature === END_TO_END).length === 4 && d.cases.filter((c) => c.kind === 'flow').every((c) => c.feature === END_TO_END) && d.warnings.some((w) => w.includes(`returned 6 end-to-end flows; the first ${END_TO_END_CAP} were kept`)) && d.warnings.some((w) => w.includes('end-to-end flow was not written')) && d.cases.at(-1)!.feature === END_TO_END);
  check('B15. list items lose a leading number or dash, and the description its doubled spaces', JSON.stringify(d.overview.prerequisites) === '["An admin account","A product in stock"]' && byScenario('A 7 character')!.steps[1] === 'Type a 7 character password' && !d.overview.description.includes('  '));

  check('C1. coverage is counted by the code: 6 rules, 5 with a requirement case', d.coverage.rules === 6 && d.coverage.withCase === 5 && d.coverage.uncovered.length === 1, JSON.stringify(d.coverage));
  check('C2. R6 has an edge case and three flows citing it and is still uncovered: only a requirement case covers a rule', d.coverage.uncovered[0]!.id === 'R6' && d.cases.some((c) => c.kind === 'edge' && c.ruleIds.includes('R6')) && d.cases.filter((c) => c.kind === 'flow' && c.ruleIds.includes('R6')).length >= 3);
  check('C3. a rule with only a question reads "open question Q3", never "covered"', d.coverage.uncovered[0]!.reason === 'open question Q3', d.coverage.uncovered[0]!.reason);
  const follow = f.calls.find((c) => c.followUp)!;
  check('C4. the follow-up names exactly the rule with no case and no question (R5), and registration, whose rule has a question, gets none', follow.feature === 'cart' && follow.user.includes('R5 [validation]') && !follow.user.includes('R4 [') && f.calls.filter((c) => c.followUp).length === 1);
  check('C5. the summary line carries the counts and names the uncovered rule', designSummaryLine(d) === 'Test design: 13 case(s) (3 edge, 4 end-to-end), 5 open question(s); 5 of 6 rule(s) have a case; no case for: R6 (open question Q3)', designSummaryLine(d));
  check('C6. a progress line per feature and one for the overview', lines.length === 4 && lines[0]!.startsWith('Test design [1/3] feature "login": 6 case(s), 2 question(s)') && lines[3]!.startsWith('Test design overview'), lines.join(' | '));

  const one = costOf('claude-sonnet-4-6', USAGE);
  check('E1. every call is priced by the model it called, all four usage fields, and the total is their sum', built.model === 'claude-sonnet-4-6' && built.calls.length === 6 && built.calls.every((c) => c.costUsd === one) && Math.abs(built.costUsd - one * 6) < 1e-12 && f.calls.every((c) => c.model === 'claude-sonnet-4-6'), `${built.costUsd} vs ${one * 6}`);
  const f2 = fake(SCRIPT());
  const opus = await buildTestDesign({ map: MAP, client: f2.client, model: 'claude-opus-5-5' });
  check('E2. another model is called and priced as that model', f2.calls.every((c) => c.model === 'claude-opus-5-5') && Math.abs(opus.costUsd - costOf('claude-opus-5-5', USAGE) * 6) < 1e-12 && opus.costUsd !== built.costUsd);
  check('E3. the default model comes from the stage table and QA_CORE_TEST_DESIGN_MODEL overrides it', STAGE_MODELS.testDesign.defaultModel === 'claude-sonnet-4-6' && stageModel('testDesign', undefined, { QA_CORE_TEST_DESIGN_MODEL: 'claude-haiku-4-5' }) === 'claude-haiku-4-5' && stageModel('testDesign', 'claude-opus-4-7', { QA_CORE_TEST_DESIGN_MODEL: 'claude-haiku-4-5' }) === 'claude-opus-4-7');
  check('B16. prefixes: initials for a compound name, three letters otherwise, letters only, a collision takes more of the name', JSON.stringify([...casePrefixes(['login', 'logout', 'user-registration', 'oauth2', 'e2e', END_TO_END]).values()]) === '["LOG","LOGO","UR","OAU","EE","E2E"]', JSON.stringify([...casePrefixes(['login', 'logout', 'user-registration', 'oauth2', 'e2e', END_TO_END]).values()]));
  check('B17. both prompts forbid inventing and ask for strict JSON', [FEATURE_SYSTEM, OVERVIEW_SYSTEM].every((p) => /Never invent/.test(p) && /STRICT JSON/.test(p)));
}

/* ─── D. a failure never looks like a design ─── */
{
  const expectStop = async (script: Record<string, Scripted[]>, opts: { model?: string; features?: string[]; ceilingUsd?: number; spentBeforeUsd?: number } = {}): Promise<{ err: unknown; calls: number }> => {
    const x = fake(script);
    try { await buildTestDesign({ map: MAP, client: x.client, ...opts }); return { err: null, calls: x.calls.length }; }
    catch (err) { return { err, calls: x.calls.length }; }
  };
  const one = costOf('claude-sonnet-4-6', USAGE);
  const d1 = await expectStop({ login: [{ text: 'no json' }, { text: 'still no json' }] });
  check('D1. two unusable answers stop the design, naming the feature, both errors and the spend', d1.err instanceof TestDesignError && d1.calls === 2 && /Test design stopped at feature login: no usable answer in two attempts/.test((d1.err as Error).message) && (d1.err as Error).message.includes(`Spent before the stop: $${(one * 2).toFixed(4)}. Nothing was written.`) && Math.abs((d1.err as TestDesignError).costUsd - one * 2) < 1e-12, String((d1.err as Error)?.message));
  const d2 = await expectStop({ login: [{ text: '{"questions":[],"cases":[]}' }, { text: JSON.stringify({ cases: [kase({ steps: [] })] }) }] });
  check('D2. an answer that parses and holds no writable case is unusable too, never an empty design', d2.err instanceof TestDesignError && d2.calls === 2 && (d2.err as Error).message.includes('holds no test case with a scenario, steps and an expected result'), String((d2.err as Error)?.message));
  const d3 = await expectStop({ login: [{ text: LOGIN.slice(0, 400), stop: 'max_tokens' }] });
  check('D3. an answer cut off at the token cap stops at once (no retry) and says it is not a complete design', d3.err instanceof TestDesignError && d3.calls === 1 && (d3.err as Error).message.includes(`cut off at ${DESIGN_MAX_TOKENS} output tokens`), String((d3.err as Error)?.message));
  const d4 = await expectStop({ login: [{ error: new Error('Your credit balance is too low to access the Anthropic API.') }] });
  check('D4. a billing error stops at once: one call, no retry, the reason named, $0 spent', d4.err instanceof TestDesignError && d4.calls === 1 && /billing\/credit exhaustion/.test((d4.err as Error).message) && (d4.err as TestDesignError).costUsd === 0, String((d4.err as Error)?.message));
  const d5 = await expectStop(SCRIPT(), { model: 'claude-made-up-1' });
  check('D5. a model the price table does not know is refused before any call', d5.err instanceof UnknownModelError && d5.calls === 0, String((d5.err as Error)?.message));
  const d6 = await expectStop({ ...SCRIPT(), overview: [{ text: '{"riskOrder":[]}' }, { text: '{"description":""}' }] });
  check('D6. an overview with no description twice stops the design after the features were paid for, and says what was spent', d6.err instanceof TestDesignError && d6.calls === 7 && (d6.err as Error).message.includes('stopped at overview') && Math.abs((d6.err as TestDesignError).costUsd - one * 7) < 1e-12, String((d6.err as Error)?.message));
  const x7 = fake({ ...SCRIPT(), cart: [{ text: CART_FIRST }, { text: 'not json' }] });
  const d7 = await buildTestDesign({ map: MAP, client: x7.client });
  check('D7. an unusable follow-up is not fatal and not silent: R5 reads "no case written", the note names it, and no second follow-up is made', d7.design.coverage.uncovered.some((u) => u.id === 'R5' && u.reason === 'no case written') && d7.design.warnings.some((w) => w.includes('follow-up for feature "cart" returned nothing usable') && w.includes('R5')) && x7.calls.filter((c) => c.followUp).length === 1);
  const d8 = await expectStop(SCRIPT(), { features: ['cart', 'checkout'] });
  check('D8. an unknown feature name is an error naming the known ones, before any call', d8.err instanceof Error && d8.calls === 0 && (d8.err as Error).message.includes('"checkout"') && (d8.err as Error).message.includes('login, cart, user-registration, footer'), String((d8.err as Error)?.message));
  const x9 = fake(SCRIPT());
  const d9 = await buildTestDesign({ map: MAP, client: x9.client, features: ['cart'] });
  check('D9. --features limits the calls and the rule count to those features', x9.calls.map((c) => c.feature).join() === 'cart,cart,overview' && d9.design.coverage.rules === 2 && d9.design.overview.scope.length === 1);
  const d11 = await expectStop(SCRIPT(), { ceilingUsd: one * 1.5 });
  check('D11. the cost ceiling is checked before every call: two calls fit under 1.5 calls\' worth, the third never starts, and nothing is designed', d11.err instanceof TestDesignError && d11.calls === 2 && (d11.err as Error).message.includes(`the cost ceiling of $${(one * 1.5).toFixed(2)} is reached`) && (d11.err as Error).message.includes('--ceiling') && (d11.err as Error).message.includes('Nothing was written.') && Math.abs((d11.err as TestDesignError).costUsd - one * 2) < 1e-12, String((d11.err as Error)?.message));
  const d12 = await expectStop(SCRIPT(), { ceilingUsd: 0.01, spentBeforeUsd: 0.01 });
  check('D12. what the requirements map cost counts toward the ceiling: a map that used it up leaves no room for a first call', d12.err instanceof TestDesignError && d12.calls === 0 && (d12.err as TestDesignError).costUsd === 0.01, String((d12.err as Error)?.message));
  const bad = (v: number | undefined, env: NodeJS.ProcessEnv): string => { try { designCeiling(v, env); return ''; } catch (err) { return (err as Error).message; } };
  check('D13. the ceiling: $2.00 by default, the env value, the explicit value over it; zero, a negative and a non-number are errors, never "no ceiling"', DEFAULT_DESIGN_CEILING_USD === 2 && designCeiling(undefined, {}) === 2 && designCeiling(undefined, { QA_CORE_TEST_DESIGN_CEILING: '0.75' }) === 0.75 && designCeiling(5, { QA_CORE_TEST_DESIGN_CEILING: '0.75' }) === 5 && [bad(0, {}), bad(-1, {}), bad(Number.NaN, {}), bad(undefined, { QA_CORE_TEST_DESIGN_CEILING: 'cheap' })].every((m) => m.includes('must be a positive number of dollars')));
  let d10 = '';
  try { await buildTestDesign({ map: { features: [{ name: 'footer', description: '', rules: [] }], roles: [], truncated: false }, client: fake({}).client }); } catch (err) { d10 = (err as Error).message; }
  check('D10. a map with no stated rule is an error, never an empty design', d10.includes('no feature with a stated rule'), d10);
}

/* ─── F. templates ─── */
const ctx: RenderContext = { title: 'Shop', source: 'srs.md (abc123def456)', date: '2026-12-14', testPlanFile: TEST_PLAN_FILE, testCasesFile: TEST_CASES_FILE, summary: designSummaryText(d) };
{
  const t = loadTemplate();
  const plan = renderTestPlan(d, t, ctx);
  const cases = renderTestCases(d, t, ctx);
  check('F1. the shipped template loads and no placeholder is left in the plan', t.name === 'default' && !/\{\{/.test(plan) && plan.startsWith('# Shop - Test Plan\n'));
  check('F2. the plan shows every open question in a table, with its rule and area', plan.includes('| ID | Requirement | Area | Question | Answer |') && plan.includes('| Q4 | R3 | Login | Which roles count as admin? |  |') && plan.includes('| Q1 |  | Cart | Is the cart kept after sign out? |  |'));
  check('F3. the plan names the rule without a case and why', plan.includes('- R6 (User registration): The email field is required. Reason: open question Q3.'));
  check('F4. an empty list says so, never a blank that looks filled in', plan.includes(`## Out of scope\n\n${NONE_STATED}`));
  check('F5. one section per feature in the design\'s order, the flows last, each with the header row', [...cases.matchAll(/^## (.+)$/gm)].map((m) => m[1]).join(' / ') === '1. Cart / 2. User registration / 3. Login / 4. End-to-end scenarios' && cases.split('| ID | Scenario | Preconditions | Steps | Expected result | Requirement | Risk | Notes | Result |').length === 5, [...cases.matchAll(/^## (.+)$/gm)].map((m) => m[1]).join(' / '));
  const rowOf = (id: string): string => cases.split('\n').find((l) => l.startsWith(`| ${id} |`)) ?? '';
  check('F6. one table row per case', d.cases.every((c) => rowOf(c.id).length > 0) && cases.split('\n').filter((l) => /^\| [A-Z0-9]+\d \|/.test(l)).length === d.cases.length);
  const sevenChars = d.cases.find((c) => c.scenario.startsWith('A 7 character'))!;
  check('F7. steps are numbered inside one cell with <br>, and a pipe in a scenario is escaped', rowOf(sevenChars.id).includes('1. Open the **Login** page<br>2. Type a 7 character password') && cases.includes('A password of exactly 8 characters \\| boundary'));
  const nonAdmin = d.cases.find((c) => c.scenario.startsWith('A non-admin'))!;
  check('F8. the notes carry the assumption, then the question the case depends on, the edge label and the test data; a case with a question and no assumption shows the question alone', caseNotes(nonAdmin) === 'Assumption: admin means the role named admin\nOpen question: Q4' && rowOf(nonAdmin.id).includes('Assumption: admin means the role named admin<br>Open question: Q4') && rowOf('UR1').includes(EDGE_LABEL) && rowOf('CAR2').includes('| Open question: Q2<br>Test data: quantity 11 |') && !cases.includes('depends on the answer'), rowOf('CAR2'));
  check('F8b. every assumption gets its own line, and two questions read "Open questions"', caseNotes({ ...nonAdmin, assumptions: ['the count goes up by exactly 1', 'the cart starts empty'], questionIds: ['Q1', 'Q2'] }) === 'Assumption: the count goes up by exactly 1\nAssumption: the cart starts empty\nOpen questions: Q1, Q2' && caseNotes({ ...nonAdmin, assumptions: [], questionIds: [] }) === '');
  const clean: TestDesign = { ...d, questions: [], coverage: { rules: 6, withCase: 6, uncovered: [] } };
  check('F9. with nothing open the plan says so in words', renderTestPlan(clean, t, ctx).includes(NO_QUESTIONS) && renderTestPlan(clean, t, ctx).includes(ALL_RULES_COVERED));
  const trace = renderTraceability(d).split('\n');
  check('F20. the coverage table lists every rule of the designed features with its text and only the requirement cases that check it: R6 reads none though an edge case and flows cite it', trace[0] === '| Requirement | Area | What it states | Test cases |' && trace.length === 2 + 6 && trace.includes('| R6 | User registration | The email field is required. | none |') && trace.includes('| R1 | Login | The password must be at least 8 characters. | LOG4 |') && plan.includes('| R4 | Cart | Adding an item raises the cart badge by one. | CAR1 |'), trace.join(' // '));
  check('F21. the documents carry the counts as a sentence with correct plurals', designSummaryText(d) === '13 test cases (3 edge cases, 4 end-to-end flows). 5 open questions. 5 of 6 requirements have a test case.' && plan.includes(designSummaryText(d)) && cases.includes(designSummaryText(d)) && designSummaryText({ ...d, cases: d.cases.slice(0, 1), questions: d.questions.slice(0, 1), coverage: { rules: 1, withCase: 1, uncovered: [] } }) === '1 test case (0 edge cases, 0 end-to-end flows). 1 open question. 1 of 1 requirement has a test case.', designSummaryText(d));
  check('F10. a truncated requirements document is said in the plan', renderTestPlan({ ...d, truncated: true }, t, ctx).includes('rules past the limit are not in this design'));

  // A team's own layout: nine columns in its own order, three of them left for the tester, no id column on the questions.
  const own = path.join(tmpRoot, 'own-template');
  fs.mkdirSync(own, { recursive: true });
  const ownJson = {
    name: 'team',
    plan: 'plan.md',
    cases: {
      sectionHeading: '## Part {n}: {name}',
      endToEndName: 'Cross-area flows',
      columns: [
        { header: 'Case', field: 'id' }, { header: 'What is checked', field: 'scenario' }, { header: 'Setup', field: 'prerequisites' }, { header: 'Actions', field: 'steps' },
        { header: 'Pass when', field: 'expected' }, { header: 'Evidence', field: 'blank' }, { header: 'Rule', field: 'rules' }, { header: 'Status', field: 'blank' }, { header: 'Remarks', field: 'notes' },
      ],
    },
    questions: { columns: [{ header: 'Rule', field: 'rule' }, { header: 'Owner', field: 'blank' }, { header: 'Open point', field: 'question' }, { header: 'Decision', field: 'blank' }] },
  };
  fs.writeFileSync(path.join(own, 'template.json'), JSON.stringify(ownJson));
  fs.writeFileSync(path.join(own, 'plan.md'), '## About\n\n{{description}}\n\n## Open points\n\n{{questions}}\n\n## Gaps\n\n{{uncovered}}\n');
  const team = loadTemplate(own);
  const teamCases = renderTestCases(d, team, ctx);
  check('F11. a custom layout renders its own headers in its own order, its section headings and its name for the flows', teamCases.includes('| Case | What is checked | Setup | Actions | Pass when | Evidence | Rule | Status | Remarks |') && teamCases.includes('## Part 1: Cart') && teamCases.includes('## Part 4: Cross-area flows'));
  const teamRow = teamCases.split('\n').find((l) => l.startsWith('| CAR2 |'))!.split(' | ');
  check('F12. the tester\'s columns are left empty and the others land under their own header', teamRow.length === 9 && teamRow[5] === '' && teamRow[6] === 'R5' && teamRow[7] === '' && teamRow[8]!.startsWith('Open question: Q2'), JSON.stringify(teamRow));
  check('F13. a questions table with no id column still shows the id the cases point at', renderTestPlan(d, team, ctx).includes('| R3 |  | Q4: Which roles count as admin? |  |'));
  check('F14. a template is found by name under .qa-core/templates of the working directory', (() => { const cwd = path.join(tmpRoot, 'proj'); fs.mkdirSync(path.join(cwd, '.qa-core', 'templates', 'team'), { recursive: true }); fs.cpSync(own, path.join(cwd, '.qa-core', 'templates', 'team'), { recursive: true }); return loadTemplate('team', { cwd }).name === 'team'; })());

  const refused = (json: unknown, plan: string): string => { try { templateFrom(json, plan, '/tmp/t'); return ''; } catch (err) { return err instanceof TemplateError ? err.message : `not a TemplateError: ${(err as Error).message}`; } };
  const okPlan = '{{questions}} {{uncovered}}';
  for (const field of REQUIRED_CASE_FIELDS) {
    const cols = ownJson.cases.columns.filter((c) => c.field !== field);
    const msg = refused({ ...ownJson, cases: { ...ownJson.cases, columns: cols } }, okPlan);
    check(`F15. a case table with no ${field} column is refused at load`, msg.includes(`no column for ${field}`), msg);
  }
  check('F16. a plan with no {{questions}} or no {{uncovered}} is refused: a layout may not hide them', refused(ownJson, '{{uncovered}}').includes('{{questions}}') && refused(ownJson, '{{questions}}').includes('{{uncovered}}') && refused(ownJson, '{{questions}}').includes('may not hide'));
  check('F17. an unknown placeholder and an unknown column field are refused, naming the allowed ones', refused(ownJson, `${okPlan} {{owner}}`).includes('{{owner}}') && refused(ownJson, `${okPlan} {{owner}}`).includes('{{testCasesFile}}') && refused({ ...ownJson, cases: { ...ownJson.cases, columns: [...ownJson.cases.columns, { header: 'X', field: 'priority' }] } }, okPlan).includes('"priority"'));
  check('F18. a questions table with no question column is refused', refused({ ...ownJson, questions: { columns: [{ header: 'T', field: 'rule' }] } }, okPlan).includes('"question"'));
  let notFound = '';
  try { loadTemplate('no-such-template', { cwd: tmpRoot }); } catch (err) { notFound = (err as Error).message; }
  check('F19. an unknown template name is an error naming every place looked in', notFound.includes('not found') && notFound.includes(path.join('.qa-core', 'templates', 'no-such-template')) && notFound.includes(path.join('templates', 'test-design', 'no-such-template')), notFound);
}

/* ─── G. the whole command in a temp project ─── */
{
  const cwd = path.join(tmpRoot, 'project');
  const outputRoot = path.join(cwd, 'output');
  fs.mkdirSync(cwd, { recursive: true });
  const srsPath = path.join(cwd, 'shop-requirements_v2.md');
  fs.writeFileSync(srsPath, '# Shop\n\n- The password must be at least 8 characters.\n');
  let mapBuilds = 0;
  const buildMap = async (): Promise<{ map: RequirementsMap; costUsd: number }> => { mapBuilds++; return { map: MAP, costUsd: 0.0048 }; };
  const SECRET = 'S3cret-Pass-9431';
  const savedEnv = process.env.QA_CORE_TEST_PASS_SHOP_EXAMPLE;
  process.env.QA_CORE_TEST_PASS_SHOP_EXAMPLE = SECRET;
  try {
    // Refusals first: each must come before any map build and any model call.
    const refusal = async (o: Record<string, unknown>): Promise<{ message: string; calls: number; builds: number }> => {
      const x = fake(SCRIPT());
      const before = mapBuilds;
      try { await runTestDesign({ srsPath, outputRoot, cwd, url: 'https://www.shop.example/', client: x.client, buildMap, ...o }); return { message: '', calls: x.calls.length, builds: mapBuilds - before }; }
      catch (err) { return { message: (err as Error).message, calls: x.calls.length, builds: mapBuilds - before }; }
    };
    const g1 = await refusal({ url: undefined });
    check('G1. no site and no project name: refused before any spend, and the message says why the site is the better key', g1.message.includes('--url') && g1.message.includes('--project') && g1.message.includes('one set of rule ids') && g1.calls === 0 && g1.builds === 0, g1.message);
    const g2 = await refusal({ template: 'no-such-template' });
    check('G2. an unknown template: refused before any spend', g2.message.includes('not found') && g2.calls === 0 && g2.builds === 0, g2.message);
    const g3 = await refusal({ model: 'claude-made-up-1' });
    check('G3. an unpriced model: refused before any spend', g3.message.includes('unknown model id "claude-made-up-1"') && g3.calls === 0 && g3.builds === 0, g3.message);
    const g4 = await refusal({ srsPath: path.join(cwd, 'missing.md') });
    check('G4. a missing requirements file: refused before any spend', g4.message.includes('Requirements file not found') && g4.calls === 0 && g4.builds === 0, g4.message);
    check('G5. nothing was written by a refused run', !fs.existsSync(outputRoot));

    // A stop mid-design writes no design folder.
    const stopped = await refusal({ client: fake({ login: [{ error: new Error('Your credit balance is too low to access the Anthropic API.') }] }).client });
    check('G6. a billing stop mid-design writes no design (the paid-for map stays cached)', /billing/.test(stopped.message) && !fs.existsSync(path.join(outputRoot, 'shop-example', DESIGN_DIR)) && fs.existsSync(cachedMapPath(outputRoot, 'shop-example', srsContentHash(fs.readFileSync(srsPath)))), stopped.message);

    // The real run. One scripted case carries the test account's password.
    const script = SCRIPT();
    script.cart = [{ text: JSON.stringify({ questions: [{ rule: null, question: 'Is the cart kept after sign out?' }], cases: [kase({ scenario: 'Adding an item raises the badge', rules: [4], risk: 'high', testData: `sign in with password ${SECRET}` })] }) }, { text: CART_FOLLOW }];
    const x = fake(script);
    const said: string[] = [];
    const now = new Date('2026-12-14T10:00:00Z');
    const r = await runTestDesign({ srsPath, outputRoot, cwd, url: 'https://www.shop.example/', client: x.client, buildMap, onLine: (l) => said.push(l), now });
    const rel = path.relative(outputRoot, r.dir).split(path.sep);
    check('G7. the folder is output/<project>/design/<id>/, the project named by the site like an explore run', rel.length === 3 && rel[0] === 'shop-example' && rel[1] === DESIGN_DIR && RUN_ID_RE.test(rel[2]!) && r.project === 'shop-example', rel.join('/'));
    check('G8. the three files are there, and nothing else', JSON.stringify(fs.readdirSync(r.dir).sort()) === JSON.stringify([TEST_CASES_FILE, TEST_DESIGN_JSON, TEST_PLAN_FILE].sort()), fs.readdirSync(r.dir).join(','));
    check('G9. a design folder is not a run: the run scanner lists nothing under this output root', listRunDirs(outputRoot).length === 0);
    const plan = fs.readFileSync(r.files.plan, 'utf8');
    const cases = fs.readFileSync(r.files.cases, 'utf8');
    const json = JSON.parse(fs.readFileSync(r.files.json, 'utf8')) as Record<string, any>;
    check('G10. the title comes from the file name, the source names the file and the map hash, the date is the run\'s', plan.startsWith('# Shop requirements v2 - Test Plan') && plan.includes(`Source: shop-requirements_v2.md (${srsContentHash(fs.readFileSync(srsPath)).slice(0, 12)})`) && plan.includes('Date: 2026-12-14') && titleFromFile('a/b/Checkout_flow.final.docx') === 'Checkout flow final');
    check('G11. the data file holds the design, its rules, source, template, version and cost, call by call', json.version === 2 && json.rules.length === 6 && json.cases.length === 13 && json.questions.length === 5 && json.coverage.withCase === 5 && json.project === 'shop-example' && json.template === 'default' && json.source.file === 'shop-requirements_v2.md' && json.source.mapReused === true && typeof json.agentVersion === 'string' && json.cost.calls.length === 6 && json.cost.model === 'claude-sonnet-4-6' && Array.isArray(json.warnings) && json.warnings.length > 0);
    check('G12. the test account\'s password reaches none of the three files', [plan, cases, JSON.stringify(json)].every((t) => !t.includes(SECRET)) && cases.includes(CREDENTIAL_REDACTION) && JSON.stringify(json).includes(CREDENTIAL_REDACTION));
    check('G13. the ceiling is said first; the map built by the stopped run was reused: no second build, $0 for the map, and the line says reused', said[0]!.startsWith('cost ceiling: $2.00') && r.ceilingUsd === 2 && json.cost.ceilingUsd === 2 && mapBuilds === 1 && r.requirementsUsd === 0 && said[1]!.startsWith('requirements map: reused (') && said[1]!.includes('4 feature(s), 6 rule(s)'), `${mapBuilds} builds; ${said[0]} | ${said[1]}`);
    const g19 = await refusal({ ceilingUsd: 0 });
    check('G19. a ceiling of 0 is refused before any spend', g19.message.includes('must be a positive number of dollars') && g19.calls === 0 && g19.builds === 0, g19.message);
    const designUsd = costOf('claude-sonnet-4-6', USAGE) * 6;
    check('G14. the cost line is the sum of the two terms it names', r.summary.at(-1) === designCostLine(0, designUsd, 'claude-sonnet-4-6') && r.summary.at(-1) === `Cost: $${designUsd.toFixed(4)} total (map $0.0000, test design $${designUsd.toFixed(4)} on claude-sonnet-4-6)` && Math.abs(r.totalUsd - designUsd) < 1e-12 && Math.abs(json.cost.totalUsd - designUsd) < 1e-12, r.summary.at(-1));
    check('G15. the closing lines: the count line, a line per section, every note, the cost', r.summary[0] === designSummaryLine(r.design) && r.summary.includes('  Cart: 2 case(s)') && r.summary.includes('  End-to-end scenarios: 4 case(s)') && r.summary.filter((l) => l.startsWith('Note: ')).length === r.design.warnings.length);

    // A fresh project builds the map and counts its cost; --project names the folder when there is no site.
    const x2 = fake(SCRIPT());
    const r2 = await runTestDesign({ srsPath, outputRoot, cwd, project: 'New Shop (Phase 2)', client: x2.client, buildMap, title: 'Phase 2', now });
    check('G16. --project names the folder, the map is built once for it and its cost is on the line', r2.project === 'new-shop-phase-2' && projectNameSlug('  Été & Co.  ') === 't-co' && mapBuilds === 2 && r2.requirementsUsd === 0.0048 && r2.summary.at(-1) === designCostLine(0.0048, designUsd, 'claude-sonnet-4-6') && fs.readFileSync(r2.files.plan, 'utf8').startsWith('# Phase 2 - Test Plan'));
    const r3 = await runTestDesign({ srsPath, outputRoot, cwd, url: 'https://www.shop.example/', client: fake(SCRIPT()).client, buildMap, outDir: path.join(cwd, 'handover'), now });
    check('G17. --out writes the three files exactly there', r3.dir === path.join(cwd, 'handover') && fs.existsSync(path.join(cwd, 'handover', TEST_PLAN_FILE)));
    const r4 = await runTestDesign({ srsPath, outputRoot, cwd, url: 'https://www.shop.example/', client: fake(SCRIPT()).client, buildMap, now: new Date('2026-12-14T10:00:01Z') });
    check('G18. a second design of the same document gets its own folder: nothing is overwritten', r4.dir !== r.dir && fs.existsSync(r.files.plan) && fs.readdirSync(path.join(outputRoot, 'shop-example', DESIGN_DIR)).length === 2);
  } finally {
    if (savedEnv === undefined) delete process.env.QA_CORE_TEST_PASS_SHOP_EXAMPLE; else process.env.QA_CORE_TEST_PASS_SHOP_EXAMPLE = savedEnv;
  }
}

/* ─── H. the explore pipeline is not touched ─── */
{
  check('H1. test design is no explore stage: the run-report\'s per-stage models do not gain a key', !(EXPLORE_STAGES as readonly string[]).includes('testDesign') && !('testDesign' in exploreStageModels({})) && EXPLORE_STAGES.length === 7);
  check('H2. a bad QA_CORE_TEST_DESIGN_MODEL cannot refuse an explore run', unknownModelRefusal({ QA_CORE_TEST_DESIGN_MODEL: 'claude-made-up-1' }) === null);
  check('H3. the MCP tool qa_design documents every argument', Object.keys(TOOL_SCHEMAS.qa_design).join() === 'srs,srsText,url,project,template,name,features,model,ceilingUsd,rebuildSrsMap' && Object.values(TOOL_SCHEMAS.qa_design).every((s) => Boolean((s as { description?: string }).description)));
}

/* ─── I. the real CLI as a child process, against the local fake API (compiled is not executed) ─── */
{
  const cwd = path.join(tmpRoot, 'cli');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'shop.md'), '# Shop\n\n- The password must be at least 8 characters.\n');
  const agentCwd = process.cwd();
  const runCli = (args: string[], baseUrl: string): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ANTHROPIC_API_KEY: 'fixture-key-never-sent', ANTHROPIC_BASE_URL: baseUrl };
    delete env.QA_CORE_TEST_DESIGN_MODEL;
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), path.join(agentCwd, 'src/cli/design.ts'), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => { stdout += String(b); });
    child.stderr.on('data', (b) => { stderr += String(b); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  // The fake routes a haiku model to its planner script (here: the requirements map) and a sonnet model to its critic script (here: the design answers, in call order).
  const mapJson = JSON.stringify({ features: MAP.features, roles: MAP.roles });
  const api = await startFakeAnthropic({ planner: [mapJson], critic: [LOGIN, CART_FIRST, CART_FOLLOW, REG_BAD, REG_GOOD, OVERVIEW] });
  try {
    const ok = await runCli(['--srs', 'shop.md', '--url', 'https://www.shop.example/'], api.baseUrl);
    const designRoot = path.join(cwd, 'output', 'shop-example', DESIGN_DIR);
    const made = fs.existsSync(designRoot) ? fs.readdirSync(designRoot) : [];
    check('I1. the CLI exits 0, made one map call and six design calls, and wrote one design folder with the three files', ok.code === 0 && api.calls.planner === 1 && api.calls.critic === 6 && api.calls.other === 0 && made.length === 1 && fs.readdirSync(path.join(designRoot, made[0] ?? '')).length === 3, `exit ${ok.code}; calls ${JSON.stringify(api.calls)}; ${ok.stderr.slice(0, 300)}`);
    const out = ok.stdout.split('\n');
    check('I2. it prints the map line, a progress line per feature, the two paths, the counts, the cost and that nothing is verified', out.some((l) => l.includes('requirements map: built (')) && out.some((l) => l.includes('Test design [3/3] feature "user-registration"')) && out.some((l) => l.startsWith('✓ Test plan:  ' + path.join('output', 'shop-example', DESIGN_DIR))) && out.some((l) => l.startsWith('✓ Test cases: ')) && out.some((l) => l.startsWith('Test design: 13 case(s) (3 edge, 4 end-to-end), 5 open question(s); 5 of 6 rule(s) have a case; no case for: R6 (open question Q3)')) && out.some((l) => /^Cost: \$\d+\.\d{4} total \(map \$\d+\.\d{4}, test design \$\d+\.\d{4} on claude-sonnet-4-6\)$/.test(l)) && out.some((l) => l.startsWith('Not verified against a running system.')), ok.stdout.slice(-900));
    const before = { ...api.calls };
    const refused = await runCli(['--srs', 'shop.md', '--url', 'https://www.shop.example/', '--template', 'no-such-template'], api.baseUrl);
    check('I3. an unknown template exits 1 with one line and makes no API call', refused.code === 1 && refused.stderr.includes('✗ Test design template "no-such-template" not found') && api.calls.planner === before.planner && api.calls.critic === before.critic, `exit ${refused.code}; ${refused.stderr.slice(0, 200)}`);
    // The script is used up: the next design gets answers that hold no JSON object, twice, and must stop.
    const stoppedRun = await runCli(['--srs', 'shop.md', '--url', 'https://www.shop.example/'], api.baseUrl);
    check('I4. a design that cannot be built exits 1, says what was spent and that nothing was written, and leaves no second folder', stoppedRun.code === 1 && stoppedRun.stderr.includes('Test design stopped at feature login: no usable answer in two attempts') && stoppedRun.stderr.includes('Nothing was written.') && fs.readdirSync(designRoot).length === 1 && api.calls.planner === 1, `exit ${stoppedRun.code}; ${stoppedRun.stderr.slice(0, 300)}`);
    const help = await runCli(['--help'], api.baseUrl);
    check('I5. --help prints the usage and exits 0; no --srs exits 1', help.code === 0 && help.stdout.startsWith('Usage: npm run design') && (await runCli([], api.baseUrl)).code === 1);
  } finally {
    await api.close();
  }
}

/* ─── J. what a citation is worth, and what a case may state ─── */
{
  // The contact feature of the Dec 15 live check: two rules that state a refusal, and one that states the accepted path.
  const CONTACT: RequirementsMap = {
    features: [
      { name: 'contact', description: 'The contact form.', rules: [
        { id: 'R13', text: 'The contact form rejects submission when the message field is empty and shows a validation message.', type: 'validation' },
        { id: 'R14', text: 'The contact form rejects an email address without an @ sign.', type: 'validation' },
        { id: 'R15', text: 'Sending a valid message shows a thank-you page.', type: 'behavior' },
      ] },
      { name: 'cart', description: 'The cart.', rules: [
        { id: 'R6', text: 'Adding a product from its detail page increases the cart count shown in the header.', type: 'behavior' },
      ] },
    ],
    roles: [],
    truncated: false,
  };
  const happy = (o: Record<string, unknown> = {}): Record<string, unknown> => kase({ scenario: 'A valid email and a message are accepted', rules: ['R13', 'R14'], outcome: 'accepts', ...o });
  const emptyMessage = kase({ scenario: 'An empty message is rejected', rules: ['R13'], outcome: 'rejects' });
  const noAt = kase({ scenario: 'An email with no @ is rejected', rules: ['R14'], outcome: 'Rejected' });
  const thanks = kase({ scenario: 'A valid message shows the thank-you page', rules: ['R15'], outcome: 'accepts' });
  const cartCase = (o: Record<string, unknown> = {}): Record<string, unknown> => kase({ scenario: 'Adding a product raises the header count', rules: ['R6'], outcome: 'accepts', expected: ['Step 5: The cart count has increased by 1 compared to the value noted in Step 2.'], ...o });
  const overview = (endToEnd: unknown[] = []): string => JSON.stringify({ description: 'A shop with a contact form and a cart.', riskOrder: ['contact', 'cart'], outOfScope: [], prerequisites: [], testData: [], endToEnd });
  const run = async (contact: Scripted[], cart: unknown[] = [cartCase()], endToEnd: unknown[] = []): Promise<{ design: TestDesign; fake: Fake }> => {
    const x = fake({ contact, cart: [{ text: JSON.stringify({ questions: [], cases: cart }) }], overview: [{ text: overview(endToEnd) }] });
    return { design: (await buildTestDesign({ map: CONTACT, client: x.client })).design, fake: x };
  };
  const by = (design: TestDesign, start: string) => design.cases.find((c) => c.scenario.startsWith(start))!;

  const words: Array<[unknown, string | undefined]> = [['accepts', 'accepts'], ['Accepted', 'accepts'], [' ACCEPTS ', 'accepts'], ['success', 'accepts'], ['positive', 'accepts'], ['happy path', 'accepts'], ['rejects', 'rejects'], ['Rejected', 'rejects'], ['refused', 'rejects'], ['error', 'rejects'], ['negative', 'rejects'], ['invalid input', 'rejects'], ['', undefined], ['mixed', undefined], [null, undefined], [undefined, undefined], [1, undefined]];
  check('J1. the model\'s outcome word is normalized, never matched by exact string; anything else is no outcome, never a guess', words.every(([raw, want]) => outcomeOf(raw) === want), words.map(([raw, want]) => `${JSON.stringify(raw)}=${outcomeOf(raw)}/${want}`).join(' '));
  const refusals = ['Login with a wrong password shows an error and the user stays on the login page.', 'Registration with an already used email address is rejected with an error.', 'Submitting the registration form with an empty required field shows a required-field message.', CONTACT.features[0]!.rules[0]!.text, CONTACT.features[0]!.rules[1]!.text, 'A transfer above the balance is declined.', 'Guests are not allowed to open the orders page.', 'An invalid coupon code is refused.'];
  const none = ['The home page lists products with a name, an image and a price.', 'Changing a quantity on the cart page updates the line total.', CONTACT.features[1]!.rules[0]!.text, 'The email field is required.', 'Login is required to view orders.', 'A valid payment completes the order and no error is shown.', 'The order is saved without an error.', 'A locked account can be unlocked by an admin.'];
  check('J2. a rule states a refusal by its own words; "required" alone, "locked" alone and "no error" do not', refusals.every(statesRefusal) && none.every((t) => !statesRefusal(t)), `${refusals.filter((t) => !statesRefusal(t)).join(' | ')} // ${none.filter(statesRefusal).join(' | ')}`);

  // The live shape: a happy path cites both refusal rules beside the two cases that check them.
  const a = await run([{ text: JSON.stringify({ questions: [], cases: [happy(), emptyMessage, noAt, thanks] }) }]);
  const happyCase = by(a.design, 'A valid email and a message');
  check('J3. a case that shows the system accepting does not keep its citation of a rule that states a refusal: both are dropped and said, and the case becomes an edge case', happyCase.ruleIds.length === 0 && happyCase.kind === 'edge' && happyCase.outcome === 'accepts' && ['R13', 'R14'].every((id) => a.design.warnings.some((w) => w.includes('"A valid email and a message are accepted" cited ' + id) && w.includes('states a refusal') && w.includes('dropped'))) && a.design.warnings.some((w) => w.includes('is left with no rule it checks')), JSON.stringify(a.design.warnings));
  check('J4. the rules are still covered by the cases that show the refusal, with no follow-up call; an accepting case keeps a rule that states the accepted path', a.design.coverage.withCase === 4 && a.design.coverage.uncovered.length === 0 && a.fake.calls.filter((c) => c.followUp).length === 0 && by(a.design, 'An email with no @').outcome === 'rejects' && by(a.design, 'A valid message shows').ruleIds.join() === 'R15' && by(a.design, 'A valid message shows').kind === 'requirement', JSON.stringify(a.design.coverage));

  // The dangerous shape: the happy path is the ONLY case citing R14.
  const b = await run([
    { text: JSON.stringify({ questions: [], cases: [happy(), emptyMessage, thanks] }) },
    { text: JSON.stringify({ questions: [], cases: [noAt] }) },
  ]);
  const follow = b.fake.calls.find((c) => c.followUp);
  check('J5. a refusal rule cited only by an accepting case is not counted as covered: it gets the one follow-up, which names it and says why, and not the rule the other case checks', Boolean(follow) && follow!.user.includes('R14 [validation]') && follow!.user.includes('shows the system accepting') && follow!.user.includes('needs a case that shows the refusal') && !follow!.user.includes('R13 [') && b.design.coverage.withCase === 4 && by(b.design, 'An email with no @').ruleIds.join() === 'R14', follow?.user);
  const c = await run([
    { text: JSON.stringify({ questions: [], cases: [happy(), emptyMessage, thanks] }) },
    { text: JSON.stringify({ questions: [], cases: [happy({ scenario: 'Another valid email is accepted', rules: ['R14'] })] }) },
  ]);
  check('J6. when the follow-up answers with another accepting case the rule reads "no case written", never covered', c.design.coverage.withCase === 3 && c.design.coverage.uncovered.length === 1 && c.design.coverage.uncovered[0]!.id === 'R14' && c.design.coverage.uncovered[0]!.reason === 'no case written' && c.fake.calls.filter((x) => x.followUp).length === 1, JSON.stringify(c.design.coverage));

  // What is not judged.
  const e = await run([{ text: JSON.stringify({ questions: [], cases: [
    happy({ scenario: 'No outcome stated', outcome: undefined }),
    happy({ scenario: 'An outcome the code does not know', outcome: 'mixed' }),
    happy({ scenario: 'A boundary beyond the rules', kind: 'edge', rules: ['R14'] }),
    kase({ scenario: 'A refusal citing the accepted path', rules: ['R15'], outcome: 'rejects' }),
    emptyMessage, noAt, thanks,
  ] }) }], [cartCase()], [kase({ scenario: 'Send a message, then add a product', rules: ['R13', 'R15', 'R6'], kind: 'flow', outcome: 'accepts' })]);
  check('J7. not judged, so the citation stays: a case with no outcome, with an unknown outcome, an edge case, a flow, and a refusing case citing a rule that states none (one direction only)', by(e.design, 'No outcome stated').ruleIds.join() === 'R13,R14' && by(e.design, 'No outcome stated').outcome === undefined && by(e.design, 'An outcome the code').ruleIds.join() === 'R13,R14' && by(e.design, 'A boundary beyond').ruleIds.join() === 'R14' && by(e.design, 'A refusal citing').ruleIds.join() === 'R15' && by(e.design, 'Send a message').ruleIds.join() === 'R13,R15,R6' && !e.design.warnings.some((w) => w.includes('states a refusal')), JSON.stringify(e.design.warnings));

  // A number nothing of the case backs.
  const loose = a.design.warnings.filter((w) => w.includes('states the number'));
  check('J8. "increased by 1" for a rule that says "increases" is named in a note with the case id; the step references in the same sentence are not numbers', loose.length === 1 && loose[0]!.startsWith(`case ${by(a.design, 'Adding a product raises').id} ("Adding a product raises the header count") states the number 1 in its scenario or expected result`) && loose[0]!.includes('check that it is not invented'), JSON.stringify(loose));
  const backed = await run([{ text: JSON.stringify({ questions: [], cases: [emptyMessage, noAt, thanks] }) }], [cartCase({ assumptions: ['Adding one product raises the count by exactly 1.'] })]);
  check('J9. the same case with an assumption that holds the number gets no note', !backed.design.warnings.some((w) => w.includes('states the number')) && JSON.stringify(by(backed.design, 'Adding a product raises').assumptions) === '["Adding one product raises the count by exactly 1."]', JSON.stringify(backed.design.warnings));
  const base = { scenario: 'A check', expected: ['Step 2: the total is 30'], steps: ['Open the cart'], prerequisites: [], assumptions: [] as string[], testData: undefined as string | undefined };
  check('J10. a number counts as held when a cited rule, a step, a prerequisite, an assumption or the test data holds it; rule and question ids, step references and "Steps 2 to 3" are never numbers; several are listed once each',
    unstatedNumbers(base, []).join() === '30'
    && unstatedNumbers(base, ['The total is 30.']).length === 0
    && unstatedNumbers({ ...base, steps: ['Type 30 in the field'] }, []).length === 0
    && unstatedNumbers({ ...base, prerequisites: ['A cart worth 30'] }, []).length === 0
    && unstatedNumbers({ ...base, assumptions: ['the total is 30'] }, []).length === 0
    && unstatedNumbers({ ...base, testData: 'two items of 15, total 30' }, []).length === 0
    && unstatedNumbers({ ...base, scenario: 'R13 and Q4 after Step 3', expected: ['Steps 2 to 3: done', 'Steps 2\u20133: done', 'Step 4 and 5: done'] }, []).length === 0
    && unstatedNumbers({ ...base, expected: ['Step 1: 1,299.00 is shown, then 1299.00 and 7'] }, ['The price is 1,299.00']).join() === '7'
    && unstatedNumbers({ ...base, expected: ['Step 1: 5 and 5 and 6'] }, []).join() === '5,6');
  const edgeLoose = await run([{ text: JSON.stringify({ questions: [], cases: [emptyMessage, noAt, thanks] }) }], [cartCase({ rules: ['R6'], outcome: 'accepts' }), cartCase({ scenario: 'Adding two products raises the count by 2', kind: 'edge', expected: ['Step 7: the count is 2 higher'] })]);
  check('J11. an edge case goes beyond the rules by definition and is not read for numbers; the requirement case beside it still is', edgeLoose.design.warnings.filter((w) => w.includes('states the number')).length === 1 && !edgeLoose.design.warnings.some((w) => w.includes('Adding two products')));

  // Assumptions: a list, the old single string still read, nothing written by the code.
  const asm = await run([{ text: JSON.stringify({ questions: [{ rule: 'R13', question: 'Which message is shown?' }], cases: [
    kase({ scenario: 'Two assumptions', rules: ['R13'], outcome: 'rejects', assumptions: ['  The form has an **Email** field. ', 'The form has an **Email** field.', '', 'Validation runs before the page reloads.'], questions: [1] }),
    kase({ scenario: 'The old single string', rules: ['R14'], outcome: 'rejects', assumptions: undefined, assumption: 'One reading.' }),
    kase({ scenario: 'A question and no assumption', rules: ['R15'], outcome: 'accepts', questions: [1] }),
  ] }) }], [cartCase({ assumptions: ['by 1'] })], [kase({ scenario: 'Send a message, then add a product', rules: ['R15', 'R6'], kind: 'flow', assumptions: ['The same visitor does both.'] })]);
  check('J12. assumptions are a list: blanks and repeats dropped, the old single "assumption" string still read, a flow keeps its own, and a case with a question and no assumption has none', JSON.stringify(by(asm.design, 'Two assumptions').assumptions) === '["The form has an **Email** field.","Validation runs before the page reloads."]' && JSON.stringify(by(asm.design, 'The old single string').assumptions) === '["One reading."]' && JSON.stringify(by(asm.design, 'Send a message').assumptions) === '["The same visitor does both."]' && by(asm.design, 'A question and no assumption').assumptions.length === 0 && by(asm.design, 'A question and no assumption').questionIds.join() === 'Q1' && caseNotes(by(asm.design, 'A question and no assumption')) === 'Open question: Q1', JSON.stringify(asm.design.cases.map((x) => x.assumptions)));

  check('J13. both prompts carry the assumption rule word for word; the feature prompt carries the outcome rule, the overview prompt the journey rule; the case shape asks for "assumptions" and "outcome"', [FEATURE_SYSTEM, OVERVIEW_SYSTEM].every((p) => p.includes(ASSUMPTION_RULE) && p.includes('"assumptions": []') && p.includes('"outcome": "accepts"') && !p.includes('"assumption":')) && FEATURE_SYSTEM.includes(OUTCOME_RULE) && OVERVIEW_SYSTEM.includes(JOURNEY_RULE) && /not that it increases by 1/.test(ASSUMPTION_RULE) && /must not appear anywhere in the case/.test(ASSUMPTION_RULE) && /does not check a rule about refusing/.test(OUTCOME_RULE) && /ONE journey a single user makes toward one goal/.test(JOURNEY_RULE) && /never join unrelated tasks/.test(JOURNEY_RULE) && /not data for a successful action no rule describes/.test(OVERVIEW_SYSTEM));
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n${pass}/${pass + fail} checks passed.`);
if (fail > 0) process.exit(1);
console.log('OK: the test design is assembled, counted and ordered by the code, rule ids are normalized, every failure stops with its spend and writes nothing, every call is priced by its model, templates cannot hide questions or uncovered rules, an accepting case never covers a rule that states a refusal, an unbacked number is named, the code writes no assumption of its own, and the command leaves the explore pipeline untouched.');
