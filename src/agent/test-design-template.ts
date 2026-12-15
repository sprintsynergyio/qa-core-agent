/**
 * Templates for the test design documents (invariant 94).
 *
 * A template decides the LAYOUT of the Test Plan and the Test Cases
 * document: which columns, in which order, under which headers, and the
 * plan's own text around the placeholders. It never decides the content,
 * and it cannot hide what the reader must see: a template without the
 * open-questions and uncovered-rules placeholders, or whose case table has
 * no column for the id, the scenario, the steps, the expected result, the
 * rule and the notes (where the assumptions, the open questions and the edge-case label live), is
 * refused when it is loaded, before any model call.
 *
 * A template is a folder with `template.json` and the plan file it names.
 * The repo ships one neutral template (templates/test-design/default). A
 * team's own layout lives in `.qa-core/templates/<name>/`, which git
 * ignores, so a client's document format never enters the public repo.
 */
import fs from 'node:fs';
import path from 'node:path';
import { agentPackageJsonPath } from './package-version.js';
import { END_TO_END, type DesignCase, type DesignQuestion, type TestDesign } from './test-design.js';

export const DEFAULT_TEMPLATE = 'default';
/** Private templates, relative to the working directory. Ignored by git (.qa-core/). */
export const PRIVATE_TEMPLATE_DIR = path.join('.qa-core', 'templates');
/** The templates the package ships, relative to the package root. */
export const SHIPPED_TEMPLATE_DIR = path.join('templates', 'test-design');

export const CASE_FIELDS = ['id', 'scenario', 'prerequisites', 'steps', 'expected', 'rules', 'notes', 'risk', 'kind', 'testData', 'feature', 'blank'] as const;
export type CaseField = (typeof CASE_FIELDS)[number];
/** The case columns no template may leave out. */
export const REQUIRED_CASE_FIELDS: readonly CaseField[] = ['id', 'scenario', 'steps', 'expected', 'rules', 'notes'];

export const QUESTION_FIELDS = ['id', 'rule', 'feature', 'question', 'blank'] as const;
export type QuestionField = (typeof QUESTION_FIELDS)[number];

export const PLAN_PLACEHOLDERS = ['title', 'description', 'source', 'date', 'summary', 'scope', 'outOfScope', 'prerequisites', 'testData', 'testPlanFile', 'testCasesFile', 'questions', 'uncovered', 'traceability'] as const;
export type PlanPlaceholder = (typeof PLAN_PLACEHOLDERS)[number];
/** The plan placeholders no template may leave out. */
export const REQUIRED_PLAN_PLACEHOLDERS: readonly PlanPlaceholder[] = ['questions', 'uncovered'];

export interface TemplateColumn<F extends string> { header: string; field: F }

export interface DesignTemplate {
  name: string;
  /** The folder it was loaded from. */
  dir: string;
  planText: string;
  cases: {
    /** "## {n}. {name}": {n} is the section number, {name} the feature in words. */
    sectionHeading: string;
    /** The name of the last section, the flows that cross features. */
    endToEndName: string;
    columns: Array<TemplateColumn<CaseField>>;
  };
  questions: { columns: Array<TemplateColumn<QuestionField>> };
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

function columnsOf<F extends string>(raw: unknown, allowed: readonly F[], where: string): Array<TemplateColumn<F>> {
  if (!Array.isArray(raw) || raw.length === 0) throw new TemplateError(`${where}: "columns" must be a list of { "header", "field" } entries.`);
  return raw.map((c, i) => {
    const o = (typeof c === 'object' && c !== null ? c : {}) as { header?: unknown; field?: unknown };
    if (typeof o.header !== 'string' || !o.header.trim()) throw new TemplateError(`${where}: column ${i + 1} has no "header".`);
    if (typeof o.field !== 'string' || !allowed.includes(o.field as F)) {
      throw new TemplateError(`${where}: column "${o.header}" has the field ${JSON.stringify(o.field)}; allowed: ${allowed.join(', ')}.`);
    }
    return { header: o.header.trim(), field: o.field as F };
  });
}

/** Validate a parsed template.json and its plan text. Exported for the smoke. */
export function templateFrom(raw: unknown, planText: string, dir: string): DesignTemplate {
  const file = path.join(dir, 'template.json');
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new TemplateError(`${file} is not a JSON object.`);
  const o = raw as { name?: unknown; cases?: unknown; questions?: unknown };
  const cases = (typeof o.cases === 'object' && o.cases !== null ? o.cases : {}) as { sectionHeading?: unknown; endToEndName?: unknown; columns?: unknown };
  const questions = (typeof o.questions === 'object' && o.questions !== null ? o.questions : {}) as { columns?: unknown };

  const caseColumns = columnsOf(cases.columns, CASE_FIELDS, `${file} cases`);
  const missing = REQUIRED_CASE_FIELDS.filter((f) => !caseColumns.some((c) => c.field === f));
  if (missing.length > 0) {
    throw new TemplateError(`${file}: the case table has no column for ${missing.join(', ')}. A template may rename and reorder columns, but every case must show its id, scenario, steps, expected result, rule and notes (assumptions, open questions and the edge-case label are written in notes).`);
  }
  const questionColumns = columnsOf(questions.columns, QUESTION_FIELDS, `${file} questions`);
  if (!questionColumns.some((c) => c.field === 'question')) throw new TemplateError(`${file}: the questions table has no column for the field "question".`);

  const used = [...planText.matchAll(/\{\{\s*([A-Za-z]+)\s*\}\}/g)].map((m) => m[1]!);
  const unknown = [...new Set(used.filter((u) => !(PLAN_PLACEHOLDERS as readonly string[]).includes(u)))];
  if (unknown.length > 0) throw new TemplateError(`${dir}: the plan file uses unknown placeholder(s) ${unknown.map((u) => `{{${u}}}`).join(', ')}; allowed: ${PLAN_PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}.`);
  const absent = REQUIRED_PLAN_PLACEHOLDERS.filter((p) => !used.includes(p));
  if (absent.length > 0) throw new TemplateError(`${dir}: the plan file has no ${absent.map((p) => `{{${p}}}`).join(' and no ')}. A template may not hide the open questions or the requirements without a test case.`);

  const heading = typeof cases.sectionHeading === 'string' && cases.sectionHeading.trim() ? cases.sectionHeading.trim() : '## {n}. {name}';
  if (!heading.includes('{name}')) throw new TemplateError(`${file}: cases.sectionHeading must contain {name}.`);
  return {
    name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : path.basename(dir),
    dir,
    planText,
    cases: {
      sectionHeading: heading,
      endToEndName: typeof cases.endToEndName === 'string' && cases.endToEndName.trim() ? cases.endToEndName.trim() : 'End-to-end scenarios',
      columns: caseColumns,
    },
    questions: { columns: questionColumns },
  };
}

/**
 * Load a template by folder path or by name. A name is looked up in the
 * private folder first (`.qa-core/templates/<name>` under `cwd`), then among
 * the shipped ones. Not found is an error naming every place looked in.
 */
export function loadTemplate(ref: string = DEFAULT_TEMPLATE, opts: { cwd?: string; packageRoot?: string } = {}): DesignTemplate {
  const cwd = opts.cwd ?? process.cwd();
  const packageRoot = opts.packageRoot ?? path.dirname(agentPackageJsonPath());
  const candidates = [
    path.resolve(cwd, ref),
    path.join(cwd, PRIVATE_TEMPLATE_DIR, ref),
    path.join(packageRoot, SHIPPED_TEMPLATE_DIR, ref),
  ];
  const dir = candidates.find((d) => fs.existsSync(path.join(d, 'template.json')));
  if (!dir) throw new TemplateError(`Test design template "${ref}" not found. Looked for template.json in: ${candidates.join(', ')}.`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'template.json'), 'utf8'));
  } catch (err) {
    throw new TemplateError(`${path.join(dir, 'template.json')} is not valid JSON: ${(err as Error).message}`);
  }
  const planName = typeof (raw as { plan?: unknown })?.plan === 'string' ? (raw as { plan: string }).plan : 'test-plan.md';
  const planPath = path.join(dir, path.basename(planName));
  if (!fs.existsSync(planPath)) throw new TemplateError(`${dir}: the plan file ${path.basename(planName)} named by template.json does not exist.`);
  return templateFrom(raw, fs.readFileSync(planPath, 'utf8'), dir);
}

/* ─────────────────────────── rendering ─────────────────────────── */

export const NONE_STATED = 'None stated in the requirements document.';
export const NO_QUESTIONS = 'No open questions.';
export const ALL_RULES_COVERED = 'Every rule has at least one test case.';
export const EDGE_LABEL = 'Edge case (beyond requirements)';

/** One table cell: pipes escaped, line breaks as <br>. */
function cell(text: string): string {
  return text.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|').trim();
}
const numbered = (items: string[]): string => items.map((s, i) => `${i + 1}. ${s}`).join('\n');
const bullets = (items: string[]): string => (items.length > 0 ? items.map((s) => `- ${s}`).join('\n') : NONE_STATED);

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.map(cell).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}

/** "user-registration" as "User registration". */
export function featureTitle(feature: string): string {
  const words = feature.replace(/[-_]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : feature;
}

/**
 * What the notes column says for a case: one line per assumption, the open
 * questions it depends on, the edge label, the test data. A case that names
 * a question and states no assumption shows the question alone: the code
 * never writes an assumption the model did not.
 */
export function caseNotes(c: DesignCase): string {
  const parts: string[] = [];
  for (const a of c.assumptions) parts.push(`Assumption: ${a}`);
  if (c.questionIds.length > 0) parts.push(`${c.questionIds.length === 1 ? 'Open question' : 'Open questions'}: ${c.questionIds.join(', ')}`);
  if (c.kind === 'edge') parts.push(EDGE_LABEL);
  if (c.testData) parts.push(`Test data: ${c.testData}`);
  return parts.join('\n');
}

function caseCell(c: DesignCase, field: CaseField): string {
  switch (field) {
    case 'id': return c.id;
    case 'scenario': return c.scenario;
    case 'prerequisites': return c.prerequisites.length > 0 ? numbered(c.prerequisites) : 'None';
    case 'steps': return numbered(c.steps);
    case 'expected': return c.expected.join('\n');
    case 'rules': return c.ruleIds.join(', ');
    case 'notes': return caseNotes(c);
    case 'risk': return c.risk;
    case 'kind': return c.kind === 'flow' ? 'end-to-end' : c.kind;
    case 'testData': return c.testData ?? '';
    case 'feature': return c.feature === END_TO_END ? 'End-to-end' : featureTitle(c.feature);
    case 'blank': return '';
  }
}

function questionCell(q: DesignQuestion, field: QuestionField, showsId: boolean): string {
  switch (field) {
    case 'id': return q.id;
    case 'rule': return q.ruleId ?? '';
    case 'feature': return featureTitle(q.feature);
    // A layout with no id column still has to show the id the cases point at.
    case 'question': return showsId ? q.text : `${q.id}: ${q.text}`;
    case 'blank': return '';
  }
}

export interface RenderContext {
  /** The document title, without the " - Test Plan" suffix. */
  title: string;
  /** "srs.md (a1b2c3d4e5f6)". */
  source: string;
  /** YYYY-MM-DD. */
  date: string;
  /** File names of the two documents, as written next to each other. */
  testPlanFile: string;
  testCasesFile: string;
  /** The counts as a sentence (designSummaryText). */
  summary: string;
}

export function renderQuestions(design: TestDesign, template: DesignTemplate): string {
  if (design.questions.length === 0) return NO_QUESTIONS;
  const cols = template.questions.columns;
  const showsId = cols.some((c) => c.field === 'id');
  return table(cols.map((c) => c.header), design.questions.map((q) => cols.map((c) => questionCell(q, c.field, showsId))));
}

export function renderUncovered(design: TestDesign): string {
  const out = design.coverage.uncovered.length > 0
    ? design.coverage.uncovered.map((u) => `- ${u.id} (${featureTitle(u.feature)}): ${u.text} Reason: ${u.reason}.`)
    : [ALL_RULES_COVERED];
  if (design.truncated) out.push('- The requirements document was longer than the reading limit; rules past the limit are not in this design.');
  return out.join('\n');
}

/** Requirement by requirement: its text and the ids of the cases that check it. A flow or an edge case that only passes through a rule is not listed as checking it. */
export function renderTraceability(design: TestDesign): string {
  const rows = design.rules.map((r) => {
    const ids = design.cases.filter((c) => c.kind === 'requirement' && c.ruleIds.includes(r.id)).map((c) => c.id);
    return [r.id, featureTitle(r.feature), r.text, ids.length > 0 ? ids.join(', ') : 'none'];
  });
  return table(['Requirement', 'Area', 'What it states', 'Test cases'], rows);
}

/** The Test Plan document: the template's plan text with every placeholder filled. */
export function renderTestPlan(design: TestDesign, template: DesignTemplate, ctx: RenderContext): string {
  const values: Record<PlanPlaceholder, string> = {
    title: ctx.title,
    description: design.overview.description,
    source: ctx.source,
    date: ctx.date,
    summary: ctx.summary,
    scope: design.overview.scope.map((s) => `- **${featureTitle(s.feature)}**${s.description ? `: ${s.description}` : ''}`).join('\n'),
    outOfScope: bullets(design.overview.outOfScope),
    prerequisites: bullets(design.overview.prerequisites),
    testData: bullets(design.overview.testData),
    testPlanFile: ctx.testPlanFile,
    testCasesFile: ctx.testCasesFile,
    questions: renderQuestions(design, template),
    uncovered: renderUncovered(design),
    traceability: renderTraceability(design),
  };
  const text = template.planText.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (_m, name: string) => values[name as PlanPlaceholder]);
  return text.endsWith('\n') ? text : `${text}\n`;
}

/** The Test Cases document: one section per feature in the design's order, the cross-feature flows last. */
export function renderTestCases(design: TestDesign, template: DesignTemplate, ctx: RenderContext): string {
  const cols = template.cases.columns;
  const order: string[] = [];
  for (const c of design.cases) if (!order.includes(c.feature)) order.push(c.feature);
  const out: string[] = [`# ${ctx.title} - Test Cases`, '', ctx.summary, ''];
  order.forEach((feature, i) => {
    const name = feature === END_TO_END ? template.cases.endToEndName : featureTitle(feature);
    const rows = design.cases.filter((c) => c.feature === feature).map((c) => cols.map((col) => caseCell(c, col.field)));
    out.push(template.cases.sectionHeading.replace('{n}', String(i + 1)).replace('{name}', name), '', table(cols.map((c) => c.header), rows), '');
  });
  return out.join('\n');
}
