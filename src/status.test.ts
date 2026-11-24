import {expect, test} from 'bun:test'
import type {PR} from './github'
import {readiness} from './status'

const pr = (over: Partial<PR>): PR => ({
	repo: 'o/r', number: 1, title: '', url: '', isDraft: false, mergeable: 'MERGEABLE', updatedAt: '', ci: 'SUCCESS',
	additions: 0, deletions: 0, body: '', approvals: ['a'], changesRequested: [], blockingTeams: [], files: [], filesTruncated: false,
	pendingUsers: [], requestedByTeamPick: false, unresolved: [], failedChecks: [], failedRuns: [], author: 'me', myReview: null, inMergeQueue: false, queue: null,
	autoMerge: false, base: 'master', head: 'h', stackedOn: null, stackDepth: 0, stackSize: 1, ...over,
})

test('green, approved, unblocked is ready', () => {
	expect(readiness(pr({}), []).state).toBe('ready')
})

test('my problems win over waiting', () => {
	const r = readiness(pr({ci: 'FAILURE', blockingTeams: ['t']}), [])
	expect(r.state).toBe('needs-me')
	expect(r.reasons).toEqual(['CI red'])
})

test('code owners outstanding is waiting, no approvals only matters without owners', () => {
	expect(readiness(pr({blockingTeams: ['t']}), []).reasons).toEqual(['waiting on t'])
	expect(readiness(pr({approvals: []}), []).reasons).toEqual(['no approvals'])
	expect(readiness(pr({approvals: [], blockingTeams: ['t']}), []).reasons).toEqual(['waiting on t'])
})

test('a stacked PR waits for its base', () => {
	const bottom = pr({number: 1, head: 'a', blockingTeams: ['t']})
	const top = pr({number: 2, base: 'a', stackedOn: 1})
	expect(readiness(top, [bottom, top]).reasons).toEqual(['blocked by #1'])
	expect(readiness(top, [pr({number: 1, head: 'a'}), top]).state).toBe('ready')
})
