import {expect, test} from 'bun:test'
import {ownersOf, parseCodeowners} from './codeowners'

const rules = parseCodeowners(`
# comment
*                       @miroapp-dev/fallback
*.md                    @docs-person
/application/web/       @miroapp-dev/web
/application/web/lazy-modules/billing/ @miroapp-dev/billing
/packages/*/README.md   @miroapp-dev/pkg-docs
scripts/lint/           @miroapp-dev/tooling
**/translation.en.json  @miroapp-dev/i18n
/application/web/legacy/ignored.ts
`)

test('last matching rule wins', () => {
	expect(ownersOf(rules, 'application/web/lazy-modules/billing/x.ts').teams).toEqual(['billing'])
	expect(ownersOf(rules, 'application/web/other.ts').teams).toEqual(['web'])
	expect(ownersOf(rules, 'packages/foo/src/index.ts').teams).toEqual(['fallback'])
})

test('basename patterns match at any depth, single star does not cross directories', () => {
	expect(ownersOf(rules, 'packages/foo/README.md').teams).toEqual(['pkg-docs'])
	expect(ownersOf(rules, 'packages/foo/docs/README.md').users).toEqual(['docs-person'])
	expect(ownersOf(rules, 'packages/a/src/translation.en.json').teams).toEqual(['i18n'])
})

test('patterns with a slash are anchored, trailing slash means directory', () => {
	expect(ownersOf(rules, 'scripts/lint/x.js').teams).toEqual(['tooling'])
	expect(ownersOf(rules, 'other/scripts/lint/x.js').teams).toEqual(['fallback'])
	expect(ownersOf(rules, 'application/web').teams).toEqual(['fallback'])
})

test('a rule without owners makes the path unowned', () => {
	expect(ownersOf(rules, 'application/web/legacy/ignored.ts')).toEqual({teams: [], users: []})
})
