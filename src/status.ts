import type {PR} from './github'

export type State = 'needs-me' | 'waiting' | 'ready' | 'queued' | 'draft'

export interface Readiness {
	state: State
	reasons: string[]
}

export function readiness(pr: PR, all: PR[]): Readiness {
	if (pr.isDraft) return {state: 'draft', reasons: ['draft']}
	if (pr.inMergeQueue) return {state: 'queued', reasons: ['in merge queue']}

	const mine: string[] = []
	if (pr.queue?.state === 'UNMERGEABLE') mine.push('unmergeable in queue')
	if (pr.ci === 'FAILURE' || pr.ci === 'ERROR') mine.push('CI red')
	if (pr.mergeable === 'CONFLICTING') mine.push('conflicts')
	if (pr.unresolved.length) mine.push(`${pr.unresolved.length} unresolved`)
	if (pr.changesRequested.length) mine.push(`changes requested by ${pr.changesRequested.join(', ')}`)
	if (mine.length) return {state: 'needs-me', reasons: mine}

	const waiting: string[] = []
	if (pr.ci === 'PENDING' || pr.ci === 'EXPECTED') waiting.push('CI running')
	if (pr.blockingTeams.length) waiting.push(`waiting on ${pr.blockingTeams.join(', ')}`)
	else if (!pr.approvals.length) waiting.push('no approvals')
	const below = pr.stackedOn === null ? undefined : all.find(p => p.repo === pr.repo && p.number === pr.stackedOn)
	if (below && readiness(below, all).state !== 'ready') waiting.push(`blocked by #${below.number}`)
	if (waiting.length) return {state: 'waiting', reasons: waiting}

	return {state: 'ready', reasons: ['ready to merge']}
}
