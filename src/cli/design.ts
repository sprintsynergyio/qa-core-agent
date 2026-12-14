import 'dotenv/config';
import path from 'node:path';
import { parseCommaSeparated } from '../agent/parse-features.js';
import { TestDesignError } from '../agent/test-design.js';
import { runTestDesign } from '../agent/test-design-run.js';

/**
 * CLI:  npm run design -- --srs <file> (--url <site> | --project <name>)
 *                         [--template <name|dir>] [--name <title>] [--features a,b]
 *                         [--model <id>] [--ceiling <usd>] [--out <dir>] [--rebuild-srs-map]
 *
 * Requirements document in; a Test Plan, a Test Cases document and the open
 * questions out (invariant 94). No browser and no site are needed, so it
 * runs before a build exists. Nothing here is verified against a running
 * system: the explore run does that.
 */

const USAGE = [
  'Usage: npm run design -- --srs <requirements file> (--url <site> | --project <name>) [options]',
  '  --srs <file>          the requirements document: .md, .txt, .pdf or .docx',
  '  --url <site>          the site the requirements describe; names the project folder an explore run of that site uses',
  '  --project <name>      a project name, when there is no site yet',
  '  --template <name|dir> the document layout: a folder, or a name under .qa-core/templates/ or the shipped ones (default: default)',
  '  --name <title>        the document title (default: the file name)',
  '  --features a,b        design only these features of the requirements map',
  '  --model <id>          the model (default: QA_CORE_TEST_DESIGN_MODEL, else claude-sonnet-4-6)',
  '  --ceiling <usd>       stop before a model call that would start past this spend (default: QA_CORE_TEST_DESIGN_CEILING, else 2.00)',
  '  --out <dir>           write the files here instead of output/<project>/design/<id>/',
  '  --rebuild-srs-map     read the requirements again instead of reusing the cached map',
].join('\n');

interface Args { srs?: string; url?: string; project?: string; template?: string; name?: string; features: string[]; model?: string; ceiling?: number; out?: string; rebuild: boolean }

function parseArgs(argv: string[]): Args {
  const a: Args = { features: [], rebuild: false };
  const args = argv.slice(2);
  const valueOf = (flag: string, i: number): string => {
    const v = args[i];
    if (v === undefined || v.startsWith('--')) { console.error(`✗ ${flag} expects a value\n\n${USAGE}`); process.exit(1); }
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--help' || flag === '-h') { console.log(USAGE); process.exit(0); }
    else if (flag === '--srs') a.srs = valueOf(flag, ++i);
    else if (flag === '--url') a.url = valueOf(flag, ++i);
    else if (flag === '--project') a.project = valueOf(flag, ++i);
    else if (flag === '--template') a.template = valueOf(flag, ++i);
    else if (flag === '--name') a.name = valueOf(flag, ++i);
    else if (flag === '--features') a.features = parseCommaSeparated(valueOf(flag, ++i));
    else if (flag === '--model') a.model = valueOf(flag, ++i);
    else if (flag === '--ceiling') a.ceiling = Number(valueOf(flag, ++i));
    else if (flag === '--out') a.out = valueOf(flag, ++i);
    else if (flag === '--rebuild-srs-map') a.rebuild = true;
    else { console.error(`✗ unknown argument "${flag}"\n\n${USAGE}`); process.exit(1); }
  }
  if (!a.srs) { console.error(`✗ --srs <requirements file> is required\n\n${USAGE}`); process.exit(1); }
  return a;
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv);
  const cwd = process.cwd();
  const rel = (p: string): string => path.relative(cwd, p) || '.';
  console.log(`▸ Designing tests from ${rel(path.resolve(a.srs!))}`);
  const result = await runTestDesign({
    srsPath: path.resolve(a.srs!),
    outputRoot: path.join(cwd, 'output'),
    ...(a.url ? { url: a.url } : {}),
    ...(a.project ? { project: a.project } : {}),
    ...(a.template ? { template: a.template } : {}),
    ...(a.name ? { title: a.name } : {}),
    ...(a.features.length > 0 ? { features: a.features } : {}),
    ...(a.model ? { model: a.model } : {}),
    ...(a.ceiling !== undefined ? { ceilingUsd: a.ceiling } : {}),
    ...(a.out ? { outDir: path.resolve(a.out) } : {}),
    rebuildMap: a.rebuild,
    ...(process.env.ANTHROPIC_API_KEY ? { apiKey: process.env.ANTHROPIC_API_KEY } : {}),
    onLine: (line) => console.log(`  ${line}`),
  });
  console.log('');
  console.log(`✓ Test plan:  ${rel(result.files.plan)}`);
  console.log(`✓ Test cases: ${rel(result.files.cases)}`);
  console.log(`  Data:       ${rel(result.files.json)} (template: ${result.template})`);
  console.log('');
  for (const line of result.summary) console.log(line);
  console.log('Not verified against a running system. An explore run with the same --srs does that.');
}

main().catch((err) => {
  // A stop names what was spent and that nothing was written; any other error is printed as it is.
  console.error(`✗ ${err instanceof TestDesignError ? err.message : (err as Error).message}`);
  process.exit(1);
});
