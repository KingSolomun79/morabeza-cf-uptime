import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * STAGING deployment guard (S-20261209-STAGING-01; owner authorization
 * 2026-12-09). Completely SEPARATE from the production guard
 * (`guarded-deploy.mjs`) — this script never touches the production
 * Worker, and the production guard is NOT modified or weakened by it.
 *
 * Fail-closed by default: without `--execute` this prints the decision and
 * exits without deploying. With `--execute`, ALL of the following must
 * hold or nothing is deployed:
 *
 * 1. STAGING_APPROVED_SHA (40-hex) equals the checked-out commit exactly
 *    (a previously approved SHA never authorizes the next one).
 * 2. HEAD is a descendant of the reviewed release head `efea272`
 *    (PR #75 lineage) — staging deploys stay on reviewed code.
 * 3. The deploy target is the staging config `wrangler.staging.jsonc`
 *    whose Worker name is `morabeza-cf-uptime-staging` (parsed from the config).
 * 4. CLOUDFLARE_ACCOUNT_ID is set to the authorized staging account.
 * 5. The staging config pins the staging D1 database (never production).
 *
 * Usage:
 *   node scripts/guarded-deploy-staging.mjs                    (decision only)
 *   STAGING_APPROVED_SHA=<40-hex> node scripts/guarded-deploy-staging.mjs --execute
 */

export const STAGING_CONFIG = 'wrangler.staging.jsonc';
export const STAGING_WORKER_NAME = 'morabeza-cf-uptime-staging';
export const STAGING_ACCOUNT_ID = '9a3b764a1239e4147251e6e608015420';
export const STAGING_D1_ID = 'ff301530-f4a3-4f50-a0c3-a7015596b0aa';
export const REVIEWED_BASE_HEAD = 'efea272d04a46a5e15d6dd871eae645db10fe468';

export class StagingGuardError extends Error {}

function isCommitSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

function git(rev) {
  const r = spawnSync('git', rev.split(' '), { encoding: 'utf8' });
  if (r.status !== 0) throw new StagingGuardError(`git ${rev} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Pure deployment decision (mirrors the production guard's shape). */
export function decideStagingDeploy(env, facts, configText) {
  if (!isCommitSha(env.STAGING_APPROVED_SHA)) {
    return { action: 'skip', reason: 'STAGING_APPROVED_SHA missing or not a 40-hex commit SHA' };
  }
  if (env.STAGING_APPROVED_SHA !== facts.headSha) {
    return {
      action: 'skip',
      reason: `STAGING_APPROVED_SHA ${env.STAGING_APPROVED_SHA} does not equal checked-out HEAD ${facts.headSha}`,
    };
  }
  const nameMatch = configText.match(/"name"\s*:\s*"([^"]+)"/);
  if (!nameMatch || nameMatch[1] !== STAGING_WORKER_NAME) {
    return {
      action: 'refuse',
      reason: `staging config Worker name is ${nameMatch ? nameMatch[1] : 'missing'} — refusing`,
    };
  }
  if (!configText.includes(STAGING_D1_ID)) {
    return { action: 'refuse', reason: 'staging config does not pin the staging D1 database — refusing' };
  }
  if (env.CLOUDFLARE_ACCOUNT_ID !== STAGING_ACCOUNT_ID) {
    return { action: 'refuse', reason: 'CLOUDFLARE_ACCOUNT_ID is not the authorized staging account — refusing' };
  }
  if (!facts.ancestorOk) {
    return { action: 'refuse', reason: `HEAD is not a descendant of the reviewed head ${REVIEWED_BASE_HEAD.slice(0, 7)} — refusing` };
  }
  return { action: 'deploy' };
}

function main() {
  const execute = process.argv.includes('--execute');
  const headSha = git('rev-parse HEAD');
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', REVIEWED_BASE_HEAD, 'HEAD']);
  const facts = { headSha, ancestorOk: ancestor.status === 0 };
  const configText = readFileSync(resolve(STAGING_CONFIG), 'utf8');
  const decision = decideStagingDeploy(process.env, facts, configText);

  console.log(`staging guard — HEAD ${headSha}`);
  if (decision.action === 'deploy' && !execute) {
    console.log('CHECKS PASSED — STAGING DEPLOYMENT NOT REQUESTED (pass --execute to deploy)');
    return;
  }
  if (decision.action === 'deploy') {
    console.log('CHECKS PASSED — deploying staging Worker');
    const r = spawnSync('npx', ['wrangler', 'deploy', '-c', STAGING_CONFIG], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (r.status !== 0) process.exit(r.status ?? 1);
    return;
  }
  console.log(
    decision.action === 'refuse'
      ? `STAGING GUARD REFUSED: ${decision.reason}`
      : `CHECKS NOT SATISFIED — STAGING DEPLOYMENT NOT AUTHORIZED: ${decision.reason}`,
  );
  process.exitCode = decision.action === 'refuse' ? 1 : 0;
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) main();
