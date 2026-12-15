/**
 * Test design (invariant 94): from a requirements map to manual test cases,
 * a test plan and the questions the requirements leave open.
 *
 * This is its own command (`npm run design`), not a stage of an explore run:
 * it drives no browser, writes no run-report, and changes nothing an explore
 * run reads or prints. It reuses the requirements map of `--srs`, so a test
 * case cites the same rule ids (R1..Rn) the explore run plans and reports.
 *
 * What the model writes and what the code decides are kept apart:
 *   - The model writes the questions and the cases, one call per feature
 *     (so a long document is never cut off mid-design), plus one overview
 *     call for the plan text and the flows that cross features.
 *   - The code assigns every id, normalizes every rule id the model echoes
 *     (standing rule 1: never matched by exact string), drops a citation of
 *     a rule the map does not hold, orders the cases, and COUNTS which rules
 *     have a case. "Every requirement is covered" is never the model's word.
 *   - The code also decides what a citation is worth: a case that shows the
 *     system accepting input cannot check a rule that states a refusal, so
 *     that citation is dropped and said, and the rule is asked for again. A
 *     number a case states that none of its rules, assumptions, steps or data
 *     holds is named in a note. What the code cannot see (an invented field
 *     name, a mechanism) stays a prompt rule, and the documents say they are
 *     not verified.
 *   - A failure never looks like a design (standing rule 2): a response that
 *     does not parse twice, a feature whose design holds no usable case, an
 *     answer cut off at the token cap and a billing stop all throw, with
 *     what was spent, and nothing is written.
 */
import Anthropic from '@anthropic-ai/sdk';
import { costOf, priceOf, type ModelUsage } from './pricing.js';
import { stageModel } from './stage-models.js';
import { renderRequirementsBlock, type RequirementsMap, type RequirementFeature } from './requirements.js';
import { parseJsonLenient } from './critic.js';
import { classifyRunError } from './run-errors.js';

/** The feature name of the cases that cross features. */
export const END_TO_END = 'end-to-end';
/** Output cap per call. A response that stops at the cap is a failure, never a design. */
export const DESIGN_MAX_TOKENS = 12_000;
/** At most this many cross-feature flows are kept from the overview call. */
export const END_TO_END_CAP = 5;

export type DesignRisk = 'high' | 'medium' | 'low';
/** requirement: checks a stated rule. edge: goes beyond what the rules state. flow: crosses features. */
export type DesignKind = 'requirement' | 'edge' | 'flow';
/** accepts: the case shows the system doing what was asked. rejects: it shows the system refusing. */
export type DesignOutcome = 'accepts' | 'rejects';

export interface DesignQuestion {
  /** Q1, Q2, ... assigned by the code, in document order. */
  id: string;
  /** The rule the question is about; absent when it concerns the whole feature. */
  ruleId?: string;
  feature: string;
  text: string;
}

export interface DesignCase {
  /** Assigned by the code: a short feature prefix and a number (LOG1, UR2, E2E1). */
  id: string;
  feature: string;
  scenario: string;
  prerequisites: string[];
  steps: string[];
  expected: string[];
  /** Known rule ids only, normalized. */
  ruleIds: string[];
  kind: DesignKind;
  risk: DesignRisk;
  /** Every detail the case states that the rules do not give, one entry per detail. Empty when there is none. */
  assumptions: string[];
  /** What the case shows, in the model's word, normalized. Absent when the model did not say; such a case's citations are not judged. */
  outcome?: DesignOutcome;
  /** The open questions the case depends on. */
  questionIds: string[];
  testData?: string;
}

export interface UncoveredRule {
  id: string;
  feature: string;
  text: string;
  /** "open question Q3" when a question names the rule, else "no case written". */
  reason: string;
}

export interface TestDesign {
  /** 2 since a case carries "assumptions" (a list) and "outcome"; version 1 held one "assumption" string. */
  version: 2;
  model: string;
  overview: {
    description: string;
    /** Every designed feature, highest risk first. */
    scope: Array<{ feature: string; description: string }>;
    outOfScope: string[];
    prerequisites: string[];
    testData: string[];
  };
  /** Every rule of the designed features, in the design's order, as the requirements map states it. */
  rules: Array<{ id: string; feature: string; text: string }>;
  questions: DesignQuestion[];
  cases: DesignCase[];
  coverage: {
    /** Rules in the designed features. */
    rules: number;
    /** Rules a requirement case cites. Counted by the code. */
    withCase: number;
    uncovered: UncoveredRule[];
  };
  /** Everything the code dropped, changed or could not place. Never empty-by-omission. */
  warnings: string[];
  /** True when the SRS was cut at the extraction cap, so rules past it are not designed. */
  truncated: boolean;
}

export interface DesignCall {
  /** "feature login", "feature login (follow-up)", "overview". */
  label: string;
  usage: ModelUsage;
  costUsd: number;
}

export interface TestDesignResult {
  design: TestDesign;
  model: string;
  costUsd: number;
  calls: DesignCall[];
}

/** A stop that carries what was spent before it. Nothing is written when this is thrown. */
export class TestDesignError extends Error {
  constructor(message: string, readonly costUsd: number) {
    super(message);
    this.name = 'TestDesignError';
  }
}

type DesignClient = { messages: { create: (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message> } };

export interface BuildTestDesignOptions {
  map: RequirementsMap;
  apiKey?: string;
  model?: string;
  /** Limit the design to these feature slugs. Unknown names are an error naming the known ones. */
  features?: string[];
  /**
   * Stop before a call when the spend has reached this (USD). Like the run
   * ceiling it bounds when a call may START, not its size. Unset: no ceiling.
   */
  ceilingUsd?: number;
  /** Already spent on this design before the first call (the requirements map build); counts toward the ceiling. */
  spentBeforeUsd?: number;
  /** Progress lines for the console ("Test design [2/5] feature cart: 6 cases, 1 question"). */
  onLine?: (line: string) => void;
  /** Test seam: a fake model client. Production callers leave it unset. */
  client?: DesignClient;
}

const CASE_SHAPE = `{ "scenario": "...", "prerequisites": [], "steps": ["..."], "expected": ["Step 1: ..."], "rules": ["R3"], "kind": "requirement", "outcome": "accepts", "risk": "high", "assumptions": [], "questions": [], "testData": null }`;

/**
 * The rule for a detail the requirements do not give, word for word in both
 * prompts. The first live check (Dec 15) wrote "increases by 1" for a rule
 * that says "increases", signed in with an email address for a rule that
 * names no identifier, and called a validation "client-side": three stated
 * details with no assumption covering them.
 */
export const ASSUMPTION_RULE = `Keep to the rule's own words. When a rule says a count "increases", the expected result says it increases, not that it increases by 1. A case may still need a detail the rules do not give: an amount, which field or identifier is used (signing in with an email address when the rule names no identifier), the name of a control, where or how something happens (in the browser, on the server, in a dialog). Every such detail the case states goes in "assumptions", one entry per detail, each naming the detail. A detail that is in neither the rules nor "assumptions" must not appear anywhere in the case.`;

/** What "outcome" means and what it does to a citation, in the feature prompt. The code enforces the second sentence (statesRefusal). */
export const OUTCOME_RULE = `"outcome" says what the case shows: "accepts" when the system does what the user asked, "rejects" when it refuses (an error, a validation message, a blocked submit). A case that shows valid input being accepted does not check a rule about refusing invalid input: leave that rule out of its "rules". When no rule states the accepted path, the case is an edge case.`;

/** What an end-to-end case is, in the overview prompt. Three of the five flows of the first live check joined unrelated tasks to pass through more rules. */
export const JOURNEY_RULE = `Each is ONE journey a single user makes toward one goal, crossing two or more features (find a product, add it to the cart, check the cart). Every step belongs to that journey: never add a step or visit a page only to pass through another rule, and never join unrelated tasks into one case. Fewer is better than padded; an empty array when the rules describe no such journey.`;

export const FEATURE_SYSTEM = `You are a senior QA test designer. From stated requirement rules you write manual test cases a tester can run by hand, and you list what the requirements leave unclear.

How to work:
- Use ONLY the rules you are given. Never invent a rule, a limit, a role, a message text, a URL or test data. When a rule does not say what should happen, that is a question, not something to guess.
- Every rule of the feature gets at least one test case that would fail if that rule broke. Put the ids of the rules the case checks in "rules".
- A rule that cannot be tested as written (no expected result, an undefined term, a missing limit, an unnamed role) gets a question that names exactly what is missing. When a case still makes sense under one reasonable reading, write the case, state that reading in "assumptions", and list the question in the case's "questions".
- ${ASSUMPTION_RULE}
- ${OUTCOME_RULE}
- Add an edge case only where it earns its place: a boundary, empty or malformed input, an interrupted or repeated action. Mark it "kind": "edge". An edge case goes beyond what the rules state; cite the closest rule, or none.
- Fewer, sharper cases beat a long list. Never write two cases that check the same thing.
- "risk" is how much it hurts when the case fails in production: "high" for the core flow, money, data loss and access control; "medium" for validation and secondary flows; "low" for cosmetic or rare paths.

How to write a case:
- "scenario": one sentence that names the outcome being checked.
- "prerequisites": what must be true before step 1. An empty array when nothing is needed.
- "steps": one action per step, in order, in plain words for a tester who was not in the planning meetings. Wrap the name of a button, tab, field or page in ** **.
- "expected": results a tester can judge pass or fail, each starting with the step it follows ("Step 3: ..."). Only results the rules state or directly imply.
- "assumptions": every detail the case states that the rules do not give, one per entry. An empty array when there is none.
- "testData": the data to use when the rules state it, else null. Never invent an account, a price or a name.

Output STRICT JSON and nothing else, no prose and no markdown fence:
{
  "questions": [ { "rule": "R3", "question": "..." } ],
  "cases": [ ${CASE_SHAPE} ]
}
A question's "rule" is the id of the rule it is about, or null when it concerns the whole feature. A case's "questions" lists the 1-based positions, in this response's "questions" array, of the questions the case depends on.`;

export const OVERVIEW_SYSTEM = `You are a senior QA test designer writing the overview of a test plan from stated requirement rules. Use ONLY what the rules state. Never invent a rule, a role, a URL, a date, a person or test data.

Output STRICT JSON and nothing else, no prose and no markdown fence:
{
  "description": "2 to 4 plain sentences: what is being built and what the testing covers",
  "riskOrder": ["feature-slug"],
  "outOfScope": [],
  "prerequisites": [],
  "testData": [],
  "endToEnd": [ ${CASE_SHAPE} ]
}
- "riskOrder": every feature slug, the one whose failure would hurt the business most first.
- "outOfScope": only what the rules explicitly exclude. An empty array otherwise.
- "prerequisites": the data, access, roles, environments and other systems the rules show testing needs. An empty array when the rules name none.
- "testData": the data testers need, as the rules name it. Write "Needed: <what>" when the rules require data they do not provide. List data only for what a rule states: a rule about a refused action needs the data that triggers the refusal, not data for a successful action no rule describes. An empty array when none.
- "endToEnd": at most ${END_TO_END_CAP} cases. ${JOURNEY_RULE} Written like any case: one action per step, each expected result starting with its step ("Step 3: ..."), the rule ids it passes through in "rules", "kind": "flow".
- ${ASSUMPTION_RULE}`;

/* ─────────────────────────── parsing ─────────────────────────── */

/**
 * A rule id the model echoed, in the map's own form (R3), or null. Standing
 * rule 1: "r3", "R-3", "Rule 3", "[R3]", "R3." and the bare number 3 are the
 * same rule; anything else is no rule.
 */
export function normalizeRuleId(raw: unknown): string | null {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? `R${raw}` : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/^[[(\s]+|[\])\s]+$/g, '');
  const m = s.match(/^(?:rule|r)?\s*[-_#.:]?\s*(\d{1,4})\s*[.):]?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? `R${n}` : null;
}

/** The JSON object of a response: a fence stripped, prose around it tolerated, bad escapes repaired. Throws when none parses. */
export function parseDesignObject(text: string): Record<string, unknown> {
  let body = text.trim();
  const fence = body.match(/^```[a-z]*\s*([\s\S]*?)\s*```\s*$/i);
  if (fence && fence[1]) body = fence[1].trim();
  const first = body.indexOf('{');
  const last = body.lastIndexOf('}');
  if (first < 0 || last <= first) throw new Error('the response holds no JSON object');
  const parsed = parseJsonLenient(body.slice(first, last + 1));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('the response is not a valid JSON object');
  return parsed as Record<string, unknown>;
}

const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** A list of non-empty lines: an array of strings, or one string split on line breaks; a leading "1." or "-" is dropped. */
function lines(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\r?\n/) : [];
  return raw
    .map((x) => clean(x).replace(/^(?:\d{1,3}[.)]|[-*•])\s+/, ''))
    .filter((x) => x.length > 0);
}

interface RawQuestion { text: string; rule: unknown }
interface RawCase {
  scenario: string;
  prerequisites: string[];
  steps: string[];
  expected: string[];
  rules: unknown[];
  kind: string;
  risk: string;
  assumptions: string[];
  outcome: DesignOutcome | undefined;
  questions: unknown[];
  testData: string;
}

/**
 * What a case shows, from the model's own word (standing rule 1: never an
 * exact match): "accepts", "Accepted", "success", "positive" and "happy" are
 * accepts; "rejects", "rejected", "refused", "error", "negative" and
 * "invalid" are rejects. Anything else, and nothing at all, is undefined:
 * the case's citations are then not judged, never guessed.
 */
export function outcomeOf(raw: unknown): DesignOutcome | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (/^(accept|success|succeed|allow|positive|happy|pass)/.test(s)) return 'accepts';
  if (/^(reject|refus|den(y|ie)|declin|block|error|fail|negative|invalid)/.test(s)) return 'rejects';
  return undefined;
}

/**
 * The words that make a rule a refusal. Narrower than the Planner's
 * REJECTION_RULE_RE on purpose: there "required" and "locked" alone read as a
 * rejection, and a requirements document says "login is required to view
 * orders" about a path that succeeds. Here "required" counts only beside
 * empty, missing or blank.
 */
export const REFUSAL_RULE_RE = /\b(?:rejects?|rejected|rejection|refus(?:e|es|ed|al)|den(?:y|ies|ied)|declin(?:e|es|ed)|invalid|errors?|validation (?:message|error)s?|not (?:be )?(?:allowed|accepted|permitted)|(?:is|are) blocked)\b|\b(?:empty|missing|blank)\b[^.]*\brequired\b|\brequired\b[^.]*\b(?:empty|missing|blank)\b/i;

/** True when the rule text states that the system refuses something. "No error is shown" and "without an error" state none. */
export function statesRefusal(ruleText: string): boolean {
  const t = ruleText.replace(/\b(?:no|without(?:\s+an?|\s+any)?)\s+(?:validation\s+)?(?:errors?|message)\b/gi, ' ');
  return REFUSAL_RULE_RE.test(t);
}

const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
/** Step references ("Step 3", "Steps 2 to 3") and rule or question ids are not numbers a case states. */
const notStated = (s: string): string => s.replace(/\bsteps?\s+\d+(?:\s*(?:-|\u2013|to|and|,)\s*\d+)*/gi, ' ').replace(/\b[RQ]\d+\b/g, ' ');
const numbersIn = (s: string): string[] => (notStated(s).match(NUMBER_RE) ?? []).map((n) => n.replace(/,/g, ''));

/**
 * The numbers a case states in its scenario or expected results that none
 * of its cited rules, assumptions, steps, prerequisites or test data holds.
 * "Increases by 1" for a rule that says "increases" is the shape. Digits
 * only: a number written as a word is not seen, and the note says a number,
 * never that the case is clean.
 */
export function unstatedNumbers(c: Pick<DesignCase, 'scenario' | 'expected' | 'steps' | 'prerequisites' | 'assumptions' | 'testData'>, ruleTexts: readonly string[]): string[] {
  const held = new Set(numbersIn([...ruleTexts, ...c.steps, ...c.prerequisites, ...c.assumptions, c.testData ?? ''].join(' \n ')));
  const out: string[] = [];
  for (const n of numbersIn([c.scenario, ...c.expected].join(' \n '))) if (!held.has(n) && !out.includes(n)) out.push(n);
  return out;
}

function rawCases(v: unknown): RawCase[] {
  if (!Array.isArray(v)) return [];
  const out: RawCase[] = [];
  for (const c of v) {
    if (typeof c !== 'object' || c === null) continue;
    const o = c as Record<string, unknown>;
    out.push({
      scenario: clean(o.scenario),
      prerequisites: lines(o.prerequisites),
      steps: lines(o.steps),
      expected: lines(o.expected),
      rules: Array.isArray(o.rules) ? o.rules : o.rules === undefined || o.rules === null ? [] : [o.rules],
      kind: clean(o.kind).toLowerCase(),
      risk: clean(o.risk).toLowerCase(),
      // "assumptions" is a list; one "assumption" string (the first shape of this file) is still read.
      assumptions: [...new Set([...lines(o.assumptions), ...(typeof o.assumption === 'string' && clean(o.assumption) ? [clean(o.assumption)] : [])])],
      outcome: outcomeOf(o.outcome),
      questions: Array.isArray(o.questions) ? o.questions : o.questions === undefined || o.questions === null ? [] : [o.questions],
      testData: clean(o.testData),
    });
  }
  return out;
}

function rawQuestions(v: unknown): RawQuestion[] {
  if (!Array.isArray(v)) return [];
  const out: RawQuestion[] = [];
  for (const q of v) {
    if (typeof q === 'string') { if (clean(q)) out.push({ text: clean(q), rule: null }); continue; }
    if (typeof q !== 'object' || q === null) continue;
    const o = q as Record<string, unknown>;
    const text = clean(o.question) || clean(o.text);
    if (text) out.push({ text, rule: o.rule ?? null });
  }
  return out;
}

/** The questions and cases of one feature response, still in the model's own terms. Throws when the object does not parse. */
export function parseFeatureResponse(text: string): { questions: RawQuestion[]; cases: RawCase[] } {
  const obj = parseDesignObject(text);
  return { questions: rawQuestions(obj.questions), cases: rawCases(obj.cases) };
}

/** A 1-based position the model wrote as 2, "2", "q2" or "Q2"; null for anything else. */
function questionPosition(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^q?\s*(\d{1,3})$/i);
  return m ? Number(m[1]) || null : null;
}

const RISKS: readonly DesignRisk[] = ['high', 'medium', 'low'];
const riskOf = (s: string): DesignRisk => (RISKS.includes(s as DesignRisk) ? (s as DesignRisk) : 'medium');

/* ─────────────────────────── ids and order ─────────────────────────── */

/** A short uppercase prefix per feature, unique across the design: initials of a compound slug, else its first three letters. */
export function casePrefixes(features: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const feature of features) {
    // Letters only: a prefix that ends in a digit would read as part of the case number.
    const words = feature.split(/[^a-z]+/i).filter(Boolean);
    const letters = words.join('').toUpperCase() || 'TC';
    const base = feature === END_TO_END ? 'E2E' : words.length >= 2 ? words.map((w) => w[0]!).join('').slice(0, 4).toUpperCase() : letters.slice(0, 3);
    let prefix = base;
    // A collision takes one more letter of the name, then a letter of the alphabet.
    for (let extra = base.length + 1; taken.has(prefix) && extra <= letters.length; extra++) prefix = letters.slice(0, extra);
    for (let n = 0; taken.has(prefix); n++) prefix = `${base}${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[n % 26]}${n >= 26 ? 'X'.repeat(Math.floor(n / 26)) : ''}`;
    taken.add(prefix);
    out.set(feature, prefix);
  }
  return out;
}

/* ─────────────────────────── the build ─────────────────────────── */

interface FeatureDraft { feature: RequirementFeature; questions: RawQuestion[]; cases: RawCase[] }

/**
 * Build the design for a requirements map. One call per feature with rules,
 * at most one follow-up per feature for rules still without a case, and one
 * overview call. Throws TestDesignError (with the spend so far) on any stop.
 */
export async function buildTestDesign(opts: BuildTestDesignOptions): Promise<TestDesignResult> {
  const model = stageModel('testDesign', opts.model);
  // An unpriced model is refused before the first call, never spent (invariant 74).
  priceOf(model);
  if (!opts.client && !opts.apiKey) throw new Error('ANTHROPIC_API_KEY is not set.');
  const client: DesignClient = opts.client ?? new Anthropic({ apiKey: opts.apiKey });
  const say = opts.onLine ?? (() => undefined);

  const calls: DesignCall[] = [];
  const spent = (): number => calls.reduce((n, c) => n + c.costUsd, 0);
  const stop = (message: string): TestDesignError => new TestDesignError(`${message} Spent before the stop: $${((opts.spentBeforeUsd ?? 0) + spent()).toFixed(4)}. Nothing was written.`, (opts.spentBeforeUsd ?? 0) + spent());

  let designed = opts.map.features.filter((f) => f.rules.length > 0);
  const warnings: string[] = [];
  for (const f of opts.map.features) if (f.rules.length === 0) warnings.push(`feature "${f.name}" states no rule; no test case was designed for it`);
  if (opts.features && opts.features.length > 0) {
    const wanted = new Set(opts.features.map((f) => f.trim().toLowerCase()).filter(Boolean));
    const known = new Set(opts.map.features.map((f) => f.name));
    const unknown = [...wanted].filter((f) => !known.has(f));
    if (unknown.length > 0) throw new Error(`Unknown feature(s) ${unknown.map((f) => `"${f}"`).join(', ')}; the requirements map has: ${[...known].join(', ')}.`);
    designed = designed.filter((f) => wanted.has(f.name));
  }
  if (designed.length === 0) throw new Error('The requirements map holds no feature with a stated rule; there is nothing to design.');

  const requirementsBlock = renderRequirementsBlock(opts.map);
  const ruleHome = new Map<string, { feature: string; text: string }>();
  for (const f of opts.map.features) for (const r of f.rules) ruleHome.set(r.id, { feature: f.name, text: r.text });

  const before = opts.spentBeforeUsd ?? 0;
  const ask = async (label: string, system: string, user: string): Promise<string> => {
    // The ceiling is checked before every call: a design that would run past it stops here, whole, not half written.
    if (opts.ceilingUsd !== undefined && before + spent() >= opts.ceilingUsd) {
      throw stop(`Test design stopped before ${label}: the cost ceiling of $${opts.ceilingUsd.toFixed(2)} is reached. Raise it with --ceiling, or design fewer features per run with --features.`);
    }
    let response: Anthropic.Message;
    try {
      response = await client.messages.create({
        model,
        max_tokens: DESIGN_MAX_TOKENS,
        system: [
          { type: 'text', text: system } as Anthropic.TextBlockParam,
          // The whole map, identical on every call of the design, so calls after the first read it from the cache.
          { type: 'text', text: requirementsBlock, cache_control: { type: 'ephemeral' } } as Anthropic.TextBlockParam,
        ],
        messages: [{ role: 'user', content: user }],
      });
    } catch (err) {
      // Billing, credit and persistent API failures stop the design at once: never a retry, never a partial design.
      const cls = classifyRunError(err);
      if (cls.kind === 'other') throw err;
      throw stop(`Test design stopped at ${label}: ${cls.reason}.`);
    }
    // Priced by the model it called, all four usage fields (invariant 74).
    calls.push({ label, usage: response.usage, costUsd: costOf(model, response.usage) });
    if (response.stop_reason === 'max_tokens') throw stop(`Test design stopped at ${label}: the answer was cut off at ${DESIGN_MAX_TOKENS} output tokens, so it is not a complete design.`);
    return response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('\n');
  };

  /** One parse retry with a reminder, then a stop naming both errors. `usable` rejects a response that parses and holds nothing. */
  const askParsed = async <T>(label: string, system: string, user: string, parse: (text: string) => T, usable: (v: T) => string | null): Promise<T> => {
    const attempt = async (reminder?: string): Promise<T> => {
      const v = parse(await ask(label, system, `${reminder ? reminder + '\n\n' : ''}${user}`));
      const why = usable(v);
      if (why) throw new Error(why);
      return v;
    };
    try {
      return await attempt();
    } catch (first) {
      if (first instanceof TestDesignError) throw first;
      try {
        return await attempt('Your previous answer could not be used. Return ONLY the JSON object in the stated shape, with no prose and no markdown fence.');
      } catch (second) {
        if (second instanceof TestDesignError) throw second;
        throw stop(`Test design stopped at ${label}: no usable answer in two attempts. First: ${(first as Error).message}. Retry: ${(second as Error).message}.`);
      }
    }
  };

  /** A case the code can write: a scenario, at least one step and one expected result. */
  const writable = (c: RawCase): boolean => c.scenario.length > 0 && c.steps.length > 0 && c.expected.length > 0;
  /**
   * What a case's citations are worth. known: rules of the map, normalized.
   * unknown: what the model wrote that is no rule. refused: rules that state
   * a refusal, cited by a requirement case that shows the system accepting;
   * such a case does not check the rule (the first live check counted a
   * happy path of the contact form toward two rejection rules). An edge
   * case, a flow and a case with no stated outcome are not judged.
   */
  const citations = (c: RawCase, judge: boolean): { known: string[]; unknown: unknown[]; refused: string[] } => {
    const known: string[] = [];
    const unknown: unknown[] = [];
    const refused: string[] = [];
    for (const r of c.rules) {
      const id = normalizeRuleId(r);
      if (!(id && ruleHome.has(id))) { unknown.push(r); continue; }
      if (judge && c.kind !== 'edge' && c.outcome === 'accepts' && statesRefusal(ruleHome.get(id)!.text)) { if (!refused.includes(id)) refused.push(id); continue; }
      if (!known.includes(id)) known.push(id);
    }
    return { known, unknown, refused };
  };
  const citedBy = (cases: RawCase[]): Set<string> => {
    const out = new Set<string>();
    for (const c of cases) {
      if (!writable(c) || c.kind === 'edge') continue;
      for (const id of citations(c, true).known) out.add(id);
    }
    return out;
  };
  /** Rules a writable requirement case cited and does not check. */
  const refusedIn = (cases: RawCase[]): Set<string> => {
    const out = new Set<string>();
    for (const c of cases) if (writable(c)) for (const id of citations(c, true).refused) out.add(id);
    return out;
  };

  const drafts: FeatureDraft[] = [];
  for (const [i, feature] of designed.entries()) {
    const label = `feature ${feature.name}`;
    const ruleList = feature.rules.map((r) => `${r.id} [${r.type}] ${r.text}`).join('\n');
    const user = `Design the test cases for the feature "${feature.name}" (${feature.description || 'no description stated'}).\n\nIts rules:\n${ruleList}\n\nEvery one of these rules needs at least one case, or a question when it cannot be tested as written.`;
    const draft = await askParsed(label, FEATURE_SYSTEM, user, parseFeatureResponse, (v) => (v.cases.some(writable) ? null : 'the answer holds no test case with a scenario, steps and an expected result'));

    // Rules still without a requirement case and without a question get ONE follow-up, never a loop.
    const asked = new Set(draft.questions.map((q) => normalizeRuleId(q.rule)).filter((id): id is string => id !== null));
    const covered = citedBy(draft.cases);
    const open = feature.rules.filter((r) => !covered.has(r.id) && !asked.has(r.id));
    if (open.length > 0) {
      // A rule whose only citing case showed the system accepting is asked for again, with the reason.
      const refusedOnly = refusedIn(draft.cases);
      const why = (id: string): string => (refusedOnly.has(id) ? ' (the case that cited it shows the system accepting, which does not check this rule: it needs a case that shows the refusal)' : '');
      const followUser = `For the feature "${feature.name}" these rules have no test case and no question yet:\n${open.map((r) => `${r.id} [${r.type}] ${r.text}${why(r.id)}`).join('\n')}\n\nWrite a test case for each of them, or a question when the rule cannot be tested as written. Return only the new questions and cases, in the same JSON shape.`;
      const followLabel = `${label} (follow-up)`;
      let follow: { questions: RawQuestion[]; cases: RawCase[] } | null = null;
      try {
        follow = parseFeatureResponse(await ask(followLabel, FEATURE_SYSTEM, followUser));
      } catch (err) {
        if (err instanceof TestDesignError) throw err;
        warnings.push(`the follow-up for feature "${feature.name}" returned nothing usable (${(err as Error).message}); ${open.map((r) => r.id).join(', ')} stay without a case`);
      }
      if (follow) {
        // Question positions in the follow-up count from its own first question: shift them past the first answer's.
        const offset = draft.questions.length;
        draft.questions.push(...follow.questions);
        for (const c of follow.cases) {
          c.questions = c.questions.map((q) => { const p = questionPosition(q); return p === null ? q : p + offset; });
          draft.cases.push(c);
        }
      }
    }
    drafts.push({ feature, questions: draft.questions, cases: draft.cases });
    const kept = draft.cases.filter(writable).length;
    say(`Test design [${i + 1}/${designed.length}] feature "${feature.name}": ${kept} case(s), ${draft.questions.length} question(s) · $${spent().toFixed(4)} so far`);
  }

  const overviewUser = `Write the overview for a test plan covering these features: ${designed.map((f) => f.name).join(', ')}.`;
  const overview = await askParsed('overview', OVERVIEW_SYSTEM, overviewUser, parseDesignObject, (v) => (clean(v.description) ? null : 'the answer holds no description'));
  say(`Test design overview · $${spent().toFixed(4)} so far`);

  /* ── From here on nothing is asked: the code assembles, counts and orders. ── */

  // Feature order: the model's risk order where it names a designed feature (normalized, each once), the rest in map order.
  const slugKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const bySlug = new Map(designed.map((f) => [slugKey(f.name), f]));
  const ordered: RequirementFeature[] = [];
  for (const name of Array.isArray(overview.riskOrder) ? overview.riskOrder : []) {
    const f = typeof name === 'string' ? bySlug.get(slugKey(name)) : undefined;
    if (f && !ordered.includes(f)) ordered.push(f);
  }
  for (const f of designed) if (!ordered.includes(f)) ordered.push(f);

  const questions: DesignQuestion[] = [];
  const cases: DesignCase[] = [];
  const prefixes = casePrefixes([...ordered.map((f) => f.name), END_TO_END]);

  /** The rule ids a case keeps, with a note for every citation dropped. `judge` is false for a flow: it passes through rules and covers none. */
  const keptRules = (c: RawCase, judge: boolean): { ids: string[]; refused: string[] } => {
    const { known, unknown, refused } = citations(c, judge);
    for (const r of unknown) warnings.push(`case "${c.scenario}" cited ${JSON.stringify(r)}, which is no rule of the requirements map; the citation was dropped`);
    for (const id of refused) warnings.push(`case "${c.scenario}" cited ${id}, a rule that states a refusal, and the case shows the system accepting; it does not check that rule, so the citation was dropped`);
    return { ids: known, refused };
  };
  const rank = (c: { risk: DesignRisk; kind: DesignKind }): number => RISKS.indexOf(c.risk) * 2 + (c.kind === 'edge' ? 1 : 0);

  for (const feature of ordered) {
    const draft = drafts.find((d) => d.feature === feature)!;
    // Local question position (1-based) to the global id.
    const qIds: string[] = [];
    for (const q of draft.questions) {
      const id = `Q${questions.length + 1}`;
      const ruleId = normalizeRuleId(q.rule);
      if (q.rule !== null && q.rule !== undefined && q.rule !== '' && !(ruleId && ruleHome.has(ruleId))) {
        warnings.push(`question "${q.text}" named ${JSON.stringify(q.rule)}, which is no rule of the requirements map; it is filed under the feature`);
      }
      questions.push({ id, feature: feature.name, text: q.text, ...(ruleId && ruleHome.has(ruleId) ? { ruleId } : {}) });
      qIds.push(id);
    }
    const built: Array<Omit<DesignCase, 'id'>> = [];
    for (const c of draft.cases) {
      if (!writable(c)) {
        warnings.push(`a case of feature "${feature.name}" was not written: ${c.scenario ? `"${c.scenario}" has` : 'it has no scenario,'} ${c.steps.length} step(s) and ${c.expected.length} expected result(s)`);
        continue;
      }
      const { ids: ruleIds, refused } = keptRules(c, true);
      let kind: DesignKind = c.kind === 'edge' ? 'edge' : 'requirement';
      if (kind === 'requirement' && ruleIds.length === 0) {
        kind = 'edge';
        warnings.push(refused.length > 0
          ? `case "${c.scenario}" is left with no rule it checks; it is marked as an edge case beyond the requirements`
          : `case "${c.scenario}" cites no rule of the requirements map; it is marked as an edge case beyond the requirements`);
      }
      const questionIds: string[] = [];
      for (const q of c.questions) {
        const p = questionPosition(q);
        const id = p === null ? undefined : qIds[p - 1];
        if (id) { if (!questionIds.includes(id)) questionIds.push(id); continue; }
        warnings.push(`case "${c.scenario}" pointed at question ${JSON.stringify(q)}, which this feature's answer does not hold; the pointer was dropped`);
      }
      // No assumption is written for the model: a case that names a question and states no assumption carries the question alone.
      built.push({
        feature: feature.name, scenario: c.scenario, prerequisites: c.prerequisites, steps: c.steps, expected: c.expected,
        ruleIds, kind, risk: riskOf(c.risk), assumptions: c.assumptions, questionIds,
        ...(c.outcome ? { outcome: c.outcome } : {}),
        ...(c.testData ? { testData: c.testData } : {}),
      });
    }
    // Highest risk first, a requirement case before an edge case of the same risk; the model's order otherwise (stable sort).
    built.sort((a, b) => rank(a) - rank(b));
    const prefix = prefixes.get(feature.name)!;
    built.forEach((c, n) => cases.push({ id: `${prefix}${n + 1}`, ...c }));
  }

  // Cross-feature flows: kept only when writable, never counted as covering a rule.
  const flows = rawCases(overview.endToEnd);
  if (flows.length > END_TO_END_CAP) warnings.push(`the overview returned ${flows.length} end-to-end flows; the first ${END_TO_END_CAP} were kept`);
  let flowNo = 0;
  for (const c of flows.slice(0, END_TO_END_CAP)) {
    if (!writable(c)) { warnings.push(`an end-to-end flow was not written: ${c.scenario ? `"${c.scenario}" has` : 'it has no scenario,'} ${c.steps.length} step(s) and ${c.expected.length} expected result(s)`); continue; }
    if (c.questions.length > 0) warnings.push(`end-to-end flow "${c.scenario}" pointed at questions; the overview asks none, so the pointers were dropped`);
    cases.push({
      id: `${prefixes.get(END_TO_END)!}${++flowNo}`, feature: END_TO_END, scenario: c.scenario, prerequisites: c.prerequisites, steps: c.steps, expected: c.expected,
      ruleIds: keptRules(c, false).ids, kind: 'flow', risk: riskOf(c.risk), assumptions: c.assumptions, questionIds: [],
      ...(c.outcome ? { outcome: c.outcome } : {}),
      ...(c.testData ? { testData: c.testData } : {}),
    });
  }

  // A number a requirement case or a flow states that nothing of the case backs is named, by case id. An edge case goes beyond the rules by definition and is not read.
  for (const c of cases) {
    if (c.kind === 'edge') continue;
    const loose = unstatedNumbers(c, c.ruleIds.map((id) => ruleHome.get(id)!.text));
    if (loose.length > 0) warnings.push(`case ${c.id} ("${c.scenario}") states ${loose.length === 1 ? 'the number' : 'the numbers'} ${loose.join(', ')} in its scenario or expected result, and none of its cited rules, assumptions, steps, prerequisites or test data holds ${loose.length === 1 ? 'it' : 'them'}; check that ${loose.length === 1 ? 'it is' : 'they are'} not invented`);
  }

  // Coverage, counted here: a rule has a case when a REQUIREMENT case cites it. An edge case or a flow never covers a rule.
  const withCase = new Set<string>();
  for (const c of cases) if (c.kind === 'requirement') for (const id of c.ruleIds) withCase.add(id);
  const uncovered: UncoveredRule[] = [];
  let ruleCount = 0;
  for (const f of ordered) {
    for (const r of f.rules) {
      ruleCount++;
      if (withCase.has(r.id)) continue;
      const q = questions.filter((x) => x.ruleId === r.id).map((x) => x.id);
      uncovered.push({ id: r.id, feature: f.name, text: r.text, reason: q.length > 0 ? `open question ${q.join(', ')}` : 'no case written' });
    }
  }

  const design: TestDesign = {
    version: 2,
    model,
    overview: {
      description: clean(overview.description),
      scope: ordered.map((f) => ({ feature: f.name, description: f.description })),
      outOfScope: lines(overview.outOfScope),
      prerequisites: lines(overview.prerequisites),
      testData: lines(overview.testData),
    },
    rules: ordered.flatMap((f) => f.rules.map((r) => ({ id: r.id, feature: f.name, text: r.text }))),
    questions,
    cases,
    coverage: { rules: ruleCount, withCase: ruleCount - uncovered.length, uncovered },
    warnings,
    truncated: opts.map.truncated === true,
  };
  return { design, model, costUsd: spent(), calls };
}

/** "Test design: 31 cases (4 edge, 2 end-to-end), 3 open questions; 13 of 14 rules have a case; no case for: R4 (no case written)". */
export function designSummaryLine(design: TestDesign): string {
  const edge = design.cases.filter((c) => c.kind === 'edge').length;
  const flow = design.cases.filter((c) => c.kind === 'flow').length;
  const { rules, withCase, uncovered } = design.coverage;
  const gaps = uncovered.length > 0 ? `; no case for: ${uncovered.map((u) => `${u.id} (${u.reason})`).join(', ')}` : '';
  return `Test design: ${design.cases.length} case(s) (${edge} edge, ${flow} end-to-end), ${design.questions.length} open question(s); ${withCase} of ${rules} rule(s) have a case${gaps}`;
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The same counts as a sentence for the documents: "6 test cases (1 edge case, 1 end-to-end flow). 1 open question. 4 of 4 requirements have a test case." */
export function designSummaryText(design: TestDesign): string {
  const edge = design.cases.filter((c) => c.kind === 'edge').length;
  const flow = design.cases.filter((c) => c.kind === 'flow').length;
  const { rules, withCase } = design.coverage;
  return `${count(design.cases.length, 'test case', 'test cases')} (${count(edge, 'edge case', 'edge cases')}, ${count(flow, 'end-to-end flow', 'end-to-end flows')}). ${count(design.questions.length, 'open question', 'open questions')}. ${withCase} of ${count(rules, 'requirement', 'requirements')} ${withCase === 1 ? 'has' : 'have'} a test case.`;
}
