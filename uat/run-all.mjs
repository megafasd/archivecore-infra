// Runs the suites in order and prints one summary line each.
//   node run-all.mjs          suites 01-05 (and the browser suite if playwright-core is installed)
//   node run-all.mjs --yes    also 06-fallback and 07-resilience, which stop and restart containers
// Then: node cleanup.mjs
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dirname;
const disruptive = process.argv.includes('--yes');
const runs = ['01-ingest', '02-chat', '03-manage', '04-media', '05-focus'].map((s) => join('suites', `${s}.mjs`));
if (existsSync(join(root, 'node_modules', 'playwright-core'))) runs.push(join('ui', 'browser.mjs'));
else console.log('(skipping ui/browser.mjs: run "npm install" in this folder for playwright-core)');
if (disruptive) runs.push(join('suites', '06-fallback.mjs'), join('suites', '07-resilience.mjs'));

const summary = [];
let failed = false;
for (const file of runs) {
  console.log(`\n######## ${file}`);
  const r = spawnSync(process.execPath, [file, ...(disruptive ? ['--yes'] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  process.stdout.write(r.stdout);
  summary.push(r.stdout.match(/^== .*$/m)?.[0] ?? `== ${file}: did not finish (exit ${r.status})`);
  if (r.status !== 0) failed = true;
  if (file.includes('01-ingest') && r.status !== 0) {
    console.log('Ingestion failed; the later suites depend on it. Stopping.');
    break;
  }
}
console.log(`\n${summary.join('\n')}\n\nResults: out/results-*.json. Remove the test data: node cleanup.mjs`);
process.exitCode = failed ? 1 : 0;
