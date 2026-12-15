/**
 * The ONE test design run behind `npm run design` and the MCP `qa_design`
 * tool (invariant 94): requirements document in, Test Plan, Test Cases and
 * test-design.json out.
 *
 * Order of work, so that nothing is spent on a run that cannot finish:
 * the template is loaded and validated, every model the run calls is checked
 * against the price table, and only then is the requirements map read (from
 * the cache of the explore runs when the same SRS bytes were mapped before)
 * and the design built. The three files are written together at the end; a
 * stop before that writes nothing.
 *
 * The folder is output/<project-slug>/design/<design-id>/. It holds no
 * run-report.json, so the run indexer never reads it as a run.
 */
import fs from 'node:fs';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { priceOf } from './pricing.js';
import { stageModel } from './stage-models.js';
import { envCredentialValues, maskDeep, maskString } from './credential-leak.js';
import { newRunId, projectSlug } from './output-layout.js';
import { packageVersion } from './package-version.js';
import { countRules, requirementsMapForSrs, type BuildRequirementsMapOptions, type RequirementsMap } from './requirements.js';
import { buildTestDesign, designSummaryLine, designSummaryText, END_TO_END, type DesignCall, type TestDesign } from './test-design.js';
import { DEFAULT_TEMPLATE, featureTitle, loadTemplate, renderTestCases, renderTestPlan, type RenderContext } from './test-design-template.js';

export const TEST_PLAN_FILE = 'test-plan.md';
export const TEST_CASES_FILE = 'test-cases.md';
export const TEST_DESIGN_JSON = 'test-design.json';
/** The folder under a project that holds its designs. */
export const DESIGN_DIR = 'design';
/** The default cost ceiling of one design, in USD: the map build plus every design call. */
export const DEFAULT_DESIGN_CEILING_USD = 2.0;

/**
 * The ceiling of this design: the explicit value, else QA_CORE_TEST_DESIGN_CEILING,
 * else the default. A value that is not a positive number is an error, never
 * read as "no ceiling".
 */
export function designCeiling(explicit?: number, env: NodeJS.ProcessEnv = process.env): number {
  const fromEnv = (env.QA_CORE_TEST_DESIGN_CEILING ?? '').trim();
  const value = explicit !== undefined ? explicit : fromEnv ? Number(fromEnv) : DEFAULT_DESIGN_CEILING_USD;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`The test design cost ceiling must be a positive number of dollars, got ${JSON.stringify(explicit !== undefined ? explicit : fromEnv)}.`);
  }
  return value;
}

export interface RunTestDesignOptions {
  /** The requirements document (.md, .txt, .pdf, .docx). */
  srsPath: string;
  /** The site the requirements describe. Its host names the project folder, the same one an explore run of that site uses. */
  url?: string;
  /** A project name, when there is no site yet. Ignored when `url` is given. */
  project?: string;
  /** The directory holding the per-project folders, e.g. <cwd>/output. */
  outputRoot: string;
  /** Write the three files here instead of output/<project>/design/<id>/. */
  outDir?: string;
  /** A template name or folder (default: the shipped "default"). */
  template?: string;
  /** The document title (default: the SRS file name in words). */
  title?: string;
  model?: string;
  /** Limit the design to these feature slugs of the requirements map. */
  features?: string[];
  /** Build the requirements map again instead of reusing the cached one. */
  rebuildMap?: boolean;
  /** Cost ceiling in USD for the map build plus the design (default: QA_CORE_TEST_DESIGN_CEILING, else 2.00). */
  ceilingUsd?: number;
  apiKey?: string;
  /** Where a template name and a relative template path are resolved from (default: the working directory). */
  cwd?: string;
  onLine?: (line: string) => void;
  /** Test seams. Production callers leave them unset. */
  client?: { messages: { create: (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message> } };
  buildMap?: (opts: BuildRequirementsMapOptions) => Promise<{ map: RequirementsMap; costUsd: number }>;
  now?: Date;
}

export interface RunTestDesignResult {
  dir: string;
  files: { plan: string; cases: string; json: string };
  design: TestDesign;
  project: string;
  template: string;
  model: string;
  /** 0 when the map was reused from the cache. */
  requirementsUsd: number;
  designUsd: number;
  totalUsd: number;
  ceilingUsd: number;
  calls: DesignCall[];
  /** The closing lines, in print order. Paths are given by the caller's own renderer. */
  summary: string[];
}

/** A project folder name from free text: lowercase, hyphens, the same shape projectSlug gives a host. */
export function projectNameSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

/** "checkout-requirements_v2.docx" as "Checkout requirements v2". */
export function titleFromFile(file: string): string {
  const stem = path.basename(file, path.extname(file)).replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return stem ? stem[0]!.toUpperCase() + stem.slice(1) : 'Requirements';
}

/** "Cost: $0.1234 total (map $0.0048, test design $0.1186 on claude-sonnet-4-6)". The total is the sum of the two terms it names. */
export function designCostLine(requirementsUsd: number, designUsd: number, model: string): string {
  return `Cost: $${(requirementsUsd + designUsd).toFixed(4)} total (map $${requirementsUsd.toFixed(4)}, test design $${designUsd.toFixed(4)} on ${model})`;
}

export async function runTestDesign(opts: RunTestDesignOptions): Promise<RunTestDesignResult> {
  const say = opts.onLine ?? (() => undefined);
  if (!fs.existsSync(opts.srsPath)) throw new Error(`Requirements file not found: ${opts.srsPath}`);
  const project = opts.url ? projectSlug(opts.url) : projectNameSlug(opts.project ?? '');
  if (!project) {
    throw new Error('Give the site the requirements describe (--url https://...) or a project name (--project <name>). The site is the better choice when it exists: its host names the same project folder an explore run uses, so both read one requirements map and one set of rule ids.');
  }

  // Everything that can refuse the run without a model call comes first.
  const template = loadTemplate(opts.template ?? DEFAULT_TEMPLATE, opts.cwd ? { cwd: opts.cwd } : {});
  const model = stageModel('testDesign', opts.model);
  priceOf(model);
  priceOf(stageModel('requirements'));
  const ceilingUsd = designCeiling(opts.ceilingUsd);
  if (!opts.apiKey && !opts.client) throw new Error('ANTHROPIC_API_KEY is not set.');
  say(`cost ceiling: $${ceilingUsd.toFixed(2)} (the design stops before a call that would start past it, and then writes nothing)`);

  const mapped = await requirementsMapForSrs({
    srsPath: opts.srsPath,
    outputRoot: opts.outputRoot,
    slug: project,
    ...(opts.rebuildMap ? { rebuild: true } : {}),
    apiKey: opts.apiKey ?? '',
    ...(opts.buildMap ? { build: opts.buildMap } : {}),
  });
  say(`${mapped.line}: ${mapped.map.features.length} feature(s), ${countRules(mapped.map)} rule(s)${mapped.reused ? '' : ` · $${mapped.costUsd.toFixed(4)}`}${mapped.map.truncated ? ' · truncated at the reading limit' : ''}`);

  const built = await buildTestDesign({
    map: mapped.map,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.features && opts.features.length > 0 ? { features: opts.features } : {}),
    ...(opts.client ? { client: opts.client } : {}),
    ceilingUsd,
    spentBeforeUsd: mapped.costUsd,
    onLine: say,
  });
  const design = built.design;

  const now = opts.now ?? new Date();
  const title = (opts.title ?? '').trim() || titleFromFile(opts.srsPath);
  const ctx: RenderContext = {
    title,
    source: `${path.basename(opts.srsPath)} (${mapped.hash})`,
    date: now.toISOString().slice(0, 10),
    testPlanFile: TEST_PLAN_FILE,
    testCasesFile: TEST_CASES_FILE,
    summary: designSummaryText(design),
  };

  // Like every writer under output/: the test account's values never reach the disk (invariant 70).
  const secrets = envCredentialValues();
  const dir = opts.outDir ?? path.join(opts.outputRoot, project, DESIGN_DIR, newRunId(now));
  const files = { plan: path.join(dir, TEST_PLAN_FILE), cases: path.join(dir, TEST_CASES_FILE), json: path.join(dir, TEST_DESIGN_JSON) };
  const record = {
    ...design,
    generatedAt: now.toISOString(),
    agentVersion: packageVersion(),
    project,
    title,
    template: template.name,
    source: { file: path.basename(opts.srsPath), hash: mapped.hash, mapReused: mapped.reused },
    cost: { model: built.model, designUsd: built.costUsd, requirementsUsd: mapped.costUsd, totalUsd: mapped.costUsd + built.costUsd, ceilingUsd, calls: built.calls },
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(files.plan, maskString(renderTestPlan(design, template, ctx), secrets));
  fs.writeFileSync(files.cases, maskString(renderTestCases(design, template, ctx), secrets));
  fs.writeFileSync(files.json, JSON.stringify(maskDeep(record, secrets), null, 2) + '\n');

  const summary: string[] = [designSummaryLine(design)];
  const sections: string[] = [];
  for (const c of design.cases) if (!sections.includes(c.feature)) sections.push(c.feature);
  for (const s of sections) summary.push(`  ${s === END_TO_END ? template.cases.endToEndName : featureTitle(s)}: ${design.cases.filter((c) => c.feature === s).length} case(s)`);
  for (const w of design.warnings) summary.push(`Note: ${w}`);
  summary.push(designCostLine(mapped.costUsd, built.costUsd, built.model));

  return {
    dir, files, design, project, template: template.name, model: built.model,
    requirementsUsd: mapped.costUsd, designUsd: built.costUsd, totalUsd: mapped.costUsd + built.costUsd, ceilingUsd,
    calls: built.calls, summary,
  };
}
