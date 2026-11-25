import {$} from 'bun'
import {ownersOf, parseCodeowners} from './codeowners'

export interface Thread {
	path: string
	by: string
	body: string
}

export interface PR {
	repo: string
	number: number
	title: string
	url: string
	isDraft: boolean
	mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
	updatedAt: string
	ci: 'SUCCESS' | 'FAILURE' | 'ERROR' | 'PENDING' | 'EXPECTED' | 'NONE'
	additions: number
	deletions: number
	body: string
	approvals: string[]
	changesRequested: string[]
	blockingTeams: string[]
	files: string[]
	filesTruncated: boolean
	pendingUsers: string[]
	requestedByTeamPick: boolean
	unresolved: Thread[]
	failedChecks: {name: string; url: string}[]
	failedRuns: string[]
	author: string
	myReview: string | null
	inMergeQueue: boolean
	queue: {position: number; state: string; eta: number | null} | null
	autoMerge: boolean
	base: string
	head: string
	stackedOn: number | null
	stackDepth: number
	stackSize: number
}

let token: string | undefined
async function getToken(): Promise<string> {
	if (token) return token
	token = (await $`gh auth token`.text()).trim()
	if (!token) throw new Error('gh is not authenticated')
	return token
}

let login: string | undefined
export async function getLogin(): Promise<string> {
	if (login) return login
	login = (await $`gh api user --jq .login`.text()).trim()
	return login
}

const teamCache = new Map<string, string[]>()
async function parentTeam(org: string, slug: string): Promise<string | null> {
	const r = await $`gh api orgs/${org}/teams/${slug} --jq ${'.parent.slug // ""'}`.quiet().nothrow()
	return r.exitCode === 0 ? r.stdout.toString().trim() || null : null
}

export async function getTeams(org: string): Promise<string[]> {
	const cached = teamCache.get(org)
	if (cached) return cached
	const disk = await readDiskCache()
	const hit = disk[`teams:${org}`]
	if (hit && Date.now() - hit.at < DISK_CACHE_TTL) {
		teamCache.set(org, hit.members)
		return hit.members
	}
	// Membership in a child team counts for the parent's review requests and CODEOWNERS entries,
	// but user/teams lists only direct memberships.
	const r = await $`gh api user/teams --paginate --jq ${`[.[]|select(.organization.login=="${org}")|[.slug,.parent.slug]]`}`.quiet().nothrow()
	let slugs: string[] = []
	if (r.exitCode === 0) {
		const pairs: [string, string | null][] = []
		for (const line of r.stdout.toString().trim().split('\n')) {
			try { pairs.push(...(JSON.parse(line) as [string, string | null][])) } catch { /* ignore */ }
		}
		slugs = [...new Set(pairs.flatMap(([slug, parent]) => (parent ? [slug, parent] : [slug])))]
		for (const slug of slugs) {
			for (let parent = await parentTeam(org, slug); parent && !slugs.includes(parent); parent = await parentTeam(org, parent)) slugs.push(parent)
		}
		await writeDiskCache(`teams:${org}`, slugs)
	}
	teamCache.set(org, slugs)
	return slugs
}

const DISK_CACHE_FILE = `${process.env.HOME}/.cache/prs/github.json`
const DISK_CACHE_TTL = 24 * 3600 * 1000
type DiskCache = Record<string, {at: number; members: string[]}>
let diskCache: Promise<DiskCache> | undefined
function readDiskCache(): Promise<DiskCache> {
	diskCache ??= Bun.file(DISK_CACHE_FILE).json().catch(() => ({}))
	return diskCache
}
async function writeDiskCache(key: string, members: string[]): Promise<void> {
	const disk = await readDiskCache()
	disk[key] = {at: Date.now(), members}
	await Bun.write(DISK_CACHE_FILE, JSON.stringify(disk)).catch(() => undefined)
}

export class RateLimitError extends Error {
	constructor(public readonly resetAt: number) {
		super(`GitHub rate limit exceeded, resets ${new Date(resetAt).toTimeString().slice(0, 8)}`)
	}
}

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
	const token = await getToken()
	for (let attempt = 0; ; attempt++) {
		let res: Response
		let text: string
		try {
			res = await fetch('https://api.github.com/graphql', {
				method: 'POST',
				headers: {Authorization: `bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'prs'},
				body: JSON.stringify({query, variables}),
			})
			text = await res.text()
		} catch (e) {
			if (attempt < 3) { await new Promise(r => setTimeout(r, 1000 * 2 ** attempt)); continue }
			throw new Error(`GitHub unreachable: ${(e as Error).message.split('.')[0]}`)
		}
		let json: {data?: T; errors?: {message: string; type?: string}[]} | null = null
		try { json = JSON.parse(text) } catch { /* non-JSON body, handled below */ }
		if (res.status === 403 || res.status === 429 || json?.errors?.some(e => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message))) {
			const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000
			throw new RateLimitError(reset > Date.now() ? reset : Date.now() + 60_000)
		}
		if (json === null || res.status >= 500) {
			if (attempt < 3) { await new Promise(r => setTimeout(r, 1000 * 2 ** attempt)); continue }
			throw new Error(`GitHub returned ${res.status} ${res.statusText}: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)}`)
		}
		if (!res.ok || json.errors?.length) throw new Error(json.errors?.map(e => e.message).join('; ') ?? `${res.status} ${res.statusText}`)
		return json.data as T
	}
}

const QUERY = `query($q:String!,$after:String){
  search(query:$q,type:ISSUE,first:100,after:$after){
    pageInfo{hasNextPage endCursor}
    nodes{ ... on PullRequest {
      number title url isDraft mergeable updatedAt body additions deletions baseRefName headRefName
      isInMergeQueue autoMergeRequest{enabledAt}
      mergeQueueEntry{position state estimatedTimeToMerge}
      author{login}
      repository{nameWithOwner}
      commits(last:1){nodes{commit{statusCheckRollup{state}}}}
      reviewRequests(first:50){nodes{asCodeOwner requestedReviewer{__typename ... on Team{slug} ... on User{login}}}}
      latestReviews(first:30){nodes{author{login} state}}
      reviewThreads(first:100){nodes{isResolved path comments(first:1){nodes{author{login} body}}}}
      files(first:100){pageInfo{hasNextPage} nodes{path}}
    }}
  }
}`

type Node = {
	number: number
	title: string
	url: string
	isDraft: boolean
	baseRefName: string
	headRefName: string
	mergeable: PR['mergeable']
	isInMergeQueue: boolean
	mergeQueueEntry: {position: number; state: string; estimatedTimeToMerge: number | null} | null
	autoMergeRequest: {enabledAt: string} | null
	updatedAt: string
	body: string
	additions: number
	deletions: number
	author: {login: string} | null
	repository: {nameWithOwner: string}
	commits: {nodes: {commit: {statusCheckRollup: {state: PR['ci']} | null}}[]}
	reviewRequests: {nodes: {asCodeOwner: boolean; requestedReviewer: {__typename: string; slug?: string; login?: string} | null}[]}
	latestReviews: {nodes: {author: {login: string}; state: string}[]}
	reviewThreads: {nodes: {isResolved: boolean; path: string; comments: {nodes: {author: {login: string}; body: string}[]}}[]}
	files: {pageInfo: {hasNextPage: boolean}; nodes: {path: string}[]}
}

async function search(q: string, me: string): Promise<PR[]> {
	const out: PR[] = []
	let after: string | null = null
	for (;;) {
		const data: {search: {pageInfo: {hasNextPage: boolean; endCursor: string}; nodes: Node[]}} = await graphql(QUERY, {q, after})
		for (const n of data.search.nodes) {
			if (!n.number) continue
			const rollup = n.commits.nodes[0]?.commit.statusCheckRollup
			out.push({
				repo: n.repository.nameWithOwner,
				number: n.number,
				title: n.title,
				url: n.url,
				isDraft: n.isDraft,
				mergeable: n.mergeable,
				updatedAt: n.updatedAt,
				body: n.body ?? '',
				additions: n.additions,
				deletions: n.deletions,
				ci: rollup?.state ?? 'NONE',
				approvals: n.latestReviews.nodes.filter(r => r.state === 'APPROVED').map(r => r.author.login),
				changesRequested: n.latestReviews.nodes.filter(r => r.state === 'CHANGES_REQUESTED').map(r => r.author.login),
				blockingTeams: n.reviewRequests.nodes.flatMap(r => (r.asCodeOwner && r.requestedReviewer?.__typename === 'Team' ? [r.requestedReviewer.slug!] : [])),
				files: n.files.nodes.map(f => f.path),
				filesTruncated: n.files.pageInfo.hasNextPage,
				pendingUsers: n.reviewRequests.nodes.flatMap(r => (r.requestedReviewer?.__typename === 'User' ? [r.requestedReviewer.login!] : [])),
				requestedByTeamPick: false,
				unresolved: n.reviewThreads.nodes.filter(t => !t.isResolved).map(t => ({path: t.path, by: t.comments.nodes[0]?.author.login ?? '?', body: t.comments.nodes[0]?.body ?? ''})),
				failedChecks: [],
				failedRuns: [],
				author: n.author?.login ?? '?',
				myReview: n.latestReviews.nodes.find(r => r.author.login === me)?.state ?? null,
				inMergeQueue: n.isInMergeQueue,
				queue: n.mergeQueueEntry ? {position: n.mergeQueueEntry.position, state: n.mergeQueueEntry.state, eta: n.mergeQueueEntry.estimatedTimeToMerge} : null,
				autoMerge: n.autoMergeRequest !== null,
				base: n.baseRefName,
				head: n.headRefName,
				stackedOn: null,
				stackDepth: 0,
				stackSize: 1,
			})
		}
		if (!data.search.pageInfo.hasNextPage) break
		after = data.search.pageInfo.endCursor
	}
	await Promise.all([loadFailedRuns(out), loadCodeowners(out)])
	return out
}

type ContextNode = {name?: string; context?: string; conclusion?: string; detailsUrl?: string; state?: string; targetUrl?: string}
type FailedRunsData = {repository: Record<string, {commits: {nodes: {commit: {statusCheckRollup: {contexts: {nodes: ContextNode[]}} | null}}[]}} | null>}

async function loadFailedRuns(prs: PR[]): Promise<void> {
	const red = prs.filter(p => p.ci === 'FAILURE' || p.ci === 'ERROR')
	const byRepo = Map.groupBy(red, p => p.repo)
	await Promise.all([...byRepo].map(async ([repo, list]) => {
		const [owner, name] = repo.split('/')
		const fields = list.map(p => `p${p.number}:pullRequest(number:${p.number}){commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{... on CheckRun{name conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}}`).join(' ')
		const data = await graphql<FailedRunsData>(`query{repository(owner:"${owner}",name:"${name}"){${fields}}}`, {}).catch(() => null)
		for (const pr of list) {
			const contexts = data?.repository[`p${pr.number}`]?.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []
			const runs = new Set<string>()
			const checks: {name: string; url: string}[] = []
			for (const c of contexts) {
				const failed = c.conclusion === 'FAILURE' || c.state === 'FAILURE' || c.state === 'ERROR'
				if (!failed) continue
				const url = c.detailsUrl ?? c.targetUrl ?? ''
				checks.push({name: c.name ?? c.context ?? 'check', url})
				const m = url.match(/\/runs\/(\d+)\//)
				if (m) runs.add(m[1])
			}
			pr.failedRuns = [...runs]
			pr.failedChecks = checks
		}
	}))
}

const base = (repos: string[]) => ['is:pr', 'is:open', 'archived:false', ...repos.map(r => `repo:${r}`)]

export async function fetchPRs(repos: string[]): Promise<PR[]> {
	const me = await getLogin()
	return linkStacks(await search([...base(repos), 'author:@me'].join(' '), me))
}

export function linkStacks(prs: PR[]): PR[] {
	const byHead = new Map(prs.map(pr => [`${pr.repo}#${pr.head}`, pr]))
	const depth = (pr: PR, seen = new Set<PR>()): number => {
		const below = byHead.get(`${pr.repo}#${pr.base}`)
		if (!below || seen.has(pr)) return 0
		seen.add(pr)
		return depth(below, seen) + 1
	}
	for (const pr of prs) {
		pr.stackedOn = byHead.get(`${pr.repo}#${pr.base}`)?.number ?? null
		pr.stackDepth = depth(pr)
	}
	const placed = new Set<PR>()
	const ordered: PR[] = []
	const chainFrom = (pr: PR) => {
		const chain: PR[] = []
		let cur: PR | undefined = pr
		while (cur && !placed.has(cur)) {
			placed.add(cur)
			chain.push(cur)
			cur = prs.find(p => p.repo === cur!.repo && p.base === cur!.head)
		}
		for (const p of chain) p.stackSize = chain.length
		ordered.push(...chain)
	}
	for (const pr of prs) {
		if (placed.has(pr)) continue
		let bottom = pr
		const seen = new Set<PR>()
		for (let below = byHead.get(`${bottom.repo}#${bottom.base}`); below && !seen.has(below); below = byHead.get(`${bottom.repo}#${bottom.base}`)) { seen.add(below); bottom = below }
		chainFrom(bottom)
	}
	return ordered
}

export async function fetchForReview(repos: string[]): Promise<PR[]> {
	const me = await getLogin()
	const orgs = [...new Set(repos.map(r => r.split('/')[0]))]
	const [requested, reviewed, myTeams] = await Promise.all([
		search([...base(repos), 'review-requested:@me'].join(' '), me),
		search([...base(repos), 'reviewed-by:@me'].join(' '), me),
		Promise.all(orgs.map(getTeams)).then(all => new Set(all.flat())),
	])
	const seen = new Set<string>()
	const results = [...requested, ...reviewed].filter(pr => !seen.has(pr.url) && seen.add(pr.url))
	await markTeamPickRequests(results.filter(pr => pr.pendingUsers.includes(me) && !pr.blockingTeams.some(t => myTeams.has(t))), me)
	return results
		.filter(pr => pr.author !== me && pr.myReview !== 'APPROVED' && !pr.isDraft)
		.filter(pr => needsMyReview(pr, me, myTeams))
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function needsMyReview(pr: PR, me: string, myTeams: Set<string>): boolean {
	if ((pr.pendingUsers.includes(me) && !pr.requestedByTeamPick) || pr.myReview !== null) return true
	return pr.blockingTeams.some(t => myTeams.has(t))
}

export async function approve(pr: PR): Promise<string> {
	const r = await $`gh pr review ${pr.number} --repo ${pr.repo} --approve`.quiet().nothrow()
	return r.exitCode === 0 ? `Approved #${pr.number}` : `Approve failed: ${r.stderr.toString().trim().split('\n').pop()}`
}

export async function merge(pr: PR): Promise<string> {
	let r = await $`gh pr merge ${pr.number} --repo ${pr.repo} --auto`.quiet().nothrow()
	if (r.exitCode !== 0 && /merge method|strategy|--squash/i.test(r.stderr.toString())) {
		r = await $`gh pr merge ${pr.number} --repo ${pr.repo} --auto --squash`.quiet().nothrow()
	}
	if (r.exitCode !== 0) return `Merge failed: ${r.stderr.toString().trim().split('\n').pop()}`
	const out = r.stdout.toString() + r.stderr.toString()
	return /queue/i.test(out) ? `#${pr.number} added to the merge queue` : /auto-merge|automatically/i.test(out) ? `Auto-merge enabled for #${pr.number}` : `#${pr.number}: ${out.trim().split('\n').pop() || 'merge requested'}`
}

export function failureReport(pr: PR): string {
	const lines = [`${pr.repo}#${pr.number} ${pr.title}`, pr.url, '']
	if (pr.failedChecks.length) {
		lines.push('Failed checks:')
		for (const c of pr.failedChecks) lines.push(`- ${c.name} ${c.url}`)
	}
	if (pr.unresolved.length) {
		if (lines.length > 3) lines.push('')
		lines.push('Unresolved threads:')
		for (const t of pr.unresolved) lines.push(`- ${t.path} (${t.by}): ${t.body.replace(/\s+/g, ' ').slice(0, 300)}`)
	}
	if (pr.mergeable === 'CONFLICTING') lines.push('', 'Merge conflicts with base branch')
	return lines.join('\n')
}

export async function openInBrowser(pr: PR): Promise<void> {
	await $`open ${pr.url}`.quiet().nothrow()
}

export async function rerunFailed(pr: PR): Promise<{message: string; accepted: number; refused: number}> {
	if (pr.failedRuns.length === 0) return {message: `No failed checks on #${pr.number}`, accepted: 0, refused: 0}
	const results: string[] = []
	let accepted = 0
	let refused = 0
	for (const id of pr.failedRuns) {
		const r = await $`gh run rerun ${id} --failed --repo ${pr.repo}`.quiet().nothrow()
		if (r.exitCode === 0) { accepted++; results.push(`run ${id}`) }
		else { refused++; results.push(`run ${id} refused: ${r.stderr.toString().trim().split('\n').pop()}`) }
	}
	const prefix = accepted === 0 ? '✗ ' : ''
	return {message: `${prefix}Rerunning failed jobs of #${pr.number}: ${results.join(', ')}`, accepted, refused}
}

const CODEOWNERS_PATHS = ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']

// GitHub requires, per changed file, an approval from one of that file's owners. Review requests cannot
// tell us this: team review assignment swaps the team request for a member, who then shows asCodeOwner:false.
async function loadCodeowners(prs: PR[]): Promise<void> {
	const byRepo = Map.groupBy(prs, p => p.repo)
	await Promise.all([...byRepo].map(async ([repo, list]) => {
		const [owner, name] = repo.split('/')
		const bases = [...new Set(list.map(p => p.base))]
		// Blob.text is silently cut at 512 KB (the client CODEOWNERS is bigger), so only take the oid here and
		// read the content through the blobs API, once per distinct file.
		const fields = bases.map((b, i) => `b${i}:repository(owner:"${owner}",name:"${name}"){${CODEOWNERS_PATHS.map((f, j) => `f${j}:object(expression:${JSON.stringify(`${b}:${f}`)}){oid}`).join(' ')}}`).join(' ')
		const data = await graphql<Record<string, Record<string, {oid: string} | null>>>(`query{${fields}}`, {}).catch(() => null)
		if (!data) return
		for (const pr of list) {
			const blobs = data[`b${bases.indexOf(pr.base)}`]
			const oid = blobs && Object.values(blobs).find(b => b?.oid)?.oid
			if (!oid) continue
			const text = await getBlob(repo, oid)
			if (!text) continue
			if (pr.filesTruncated) {
				const r = await $`gh api repos/${repo}/pulls/${pr.number}/files --paginate --jq .[].filename`.quiet().nothrow()
				if (r.exitCode === 0) pr.files = r.stdout.toString().trim().split('\n').filter(Boolean)
			}
			pr.blockingTeams = await blockingOwnerTeams(owner, parseCodeowners(text), pr)
		}
	}))
}

const blobCache = new Map<string, Promise<string | null>>()
function getBlob(repo: string, oid: string): Promise<string | null> {
	const key = `${repo}@${oid}`
	let p = blobCache.get(key)
	if (!p) {
		p = $`gh api repos/${repo}/git/blobs/${oid} -H ${'Accept: application/vnd.github.raw'}`.quiet().nothrow()
			.then(r => (r.exitCode === 0 ? r.stdout.toString() : null))
		blobCache.set(key, p)
	}
	return p
}

async function blockingOwnerTeams(org: string, rules: ReturnType<typeof parseCodeowners>, pr: PR): Promise<string[]> {
	const approvers = new Set(pr.approvals)
	const blocking = new Set<string>()
	for (const file of pr.files) {
		const owners = ownersOf(rules, file)
		if (owners.users.some(u => approvers.has(u))) continue
		const memberLists = await Promise.all(owners.teams.map(t => getTeamMembers(org, t)))
		if (memberLists.some(members => members.some(m => approvers.has(m)))) continue
		for (const t of owners.teams) blocking.add(t)
	}
	return [...blocking]
}

const memberCache = new Map<string, Promise<string[]>>()
function getTeamMembers(org: string, slug: string): Promise<string[]> {
	const key = `members:${org}/${slug}`
	let p = memberCache.get(key)
	if (!p) {
		p = (async () => {
			const hit = (await readDiskCache())[key]
			if (hit && Date.now() - hit.at < DISK_CACHE_TTL) return hit.members
			const r = await $`gh api orgs/${org}/teams/${slug}/members --paginate --jq .[].login`.quiet().nothrow()
			if (r.exitCode !== 0) return []
			const members = r.stdout.toString().trim().split('\n').filter(Boolean)
			await writeDiskCache(key, members)
			return members
		})()
		memberCache.set(key, p)
	}
	return p
}

type RequestEvent = {createdAt: string; requestedReviewer: {__typename: string; login?: string} | null}
const TEAM_PICK_WINDOW_MS = 3000

// Team review assignment requests a member within a second of touching the team request itself. Such a
// request is on the team's behalf, so once the team is satisfied through CODEOWNERS it no longer needs me.
async function markTeamPickRequests(prs: PR[], me: string): Promise<void> {
	const byRepo = Map.groupBy(prs, p => p.repo)
	await Promise.all([...byRepo].map(async ([repo, list]) => {
		const [owner, name] = repo.split('/')
		const events = 'timelineItems(last:100,itemTypes:[REVIEW_REQUESTED_EVENT,REVIEW_REQUEST_REMOVED_EVENT]){nodes{... on ReviewRequestedEvent{createdAt requestedReviewer{__typename ... on User{login}}} ... on ReviewRequestRemovedEvent{createdAt requestedReviewer{__typename ... on User{login}}}}}'
		const fields = list.map(p => `p${p.number}:pullRequest(number:${p.number}){${events}}`).join(' ')
		const data = await graphql<{repository: Record<string, {timelineItems: {nodes: RequestEvent[]}} | null>}>(`query{repository(owner:"${owner}",name:"${name}"){${fields}}}`, {}).catch(() => null)
		for (const pr of list) {
			const nodes = data?.repository[`p${pr.number}`]?.timelineItems.nodes ?? []
			const teamTimes = nodes.filter(e => e.requestedReviewer?.__typename === 'Team').map(e => Date.parse(e.createdAt))
			const mine = nodes.filter(e => e.requestedReviewer?.__typename === 'User' && e.requestedReviewer.login === me).map(e => Date.parse(e.createdAt)).pop()
			pr.requestedByTeamPick = mine !== undefined && teamTimes.some(t => Math.abs(t - mine) <= TEAM_PICK_WINDOW_MS)
		}
	}))
}
