// Fail closed when a manual deployment is not gated by required reviewers or
// the precise main commit has not passed the complete Tests workflow.
const [environment] = process.argv.slice(2);
if (!['production','store'].includes(environment)) throw Error('Unknown environment');
const {GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_REF, GH_ENV_GUARD_TOKEN, GITHUB_TOKEN} = process.env;
if (GITHUB_REF !== 'refs/heads/main') throw Error('Release must use main');
if (!GH_ENV_GUARD_TOKEN || !GITHUB_TOKEN) throw Error('Missing GitHub API tokens');
async function get(path, token) {
  const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}${path}`, {headers:{Authorization:`Bearer ${token}`, Accept:'application/vnd.github+json', 'X-GitHub-Api-Version':'2022-11-28'}});
  if (!response.ok) throw Error(`GitHub API ${path}: ${response.status}`);
  return response.json();
}
const environmentInfo = await get(`/environments/${environment}`, GH_ENV_GUARD_TOKEN);
const reviewRule = environmentInfo.protection_rules?.find(rule => rule.type === 'required_reviewers');
if (!reviewRule?.reviewers?.length) throw Error(`${environment} environment needs required reviewers`);
const runs = await get(`/actions/workflows/tests.yml/runs?head_sha=${encodeURIComponent(GITHUB_SHA)}&event=push&status=completed&per_page=100`, GITHUB_TOKEN);
if (!runs.workflow_runs?.some(run => run.head_sha === GITHUB_SHA && run.head_branch === 'main' && run.conclusion === 'success')) throw Error('No successful complete Tests workflow for this exact main commit');
console.log(`${environment} reviewer protection and successful main tests verified`);
