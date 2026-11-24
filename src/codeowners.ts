export interface Owners {
	teams: string[]
	users: string[]
}

interface Rule {
	regex: RegExp
	owners: Owners
}

export function parseCodeowners(text: string): Rule[] {
	const rules: Rule[] = []
	for (const raw of text.split('\n')) {
		const line = raw.replace(/(^|\s)#.*$/, '').trim()
		if (!line) continue
		const [pattern, ...owners] = line.split(/\s+/)
		rules.push({
			regex: patternToRegex(pattern),
			owners: {
				teams: owners.flatMap(o => (o.startsWith('@') && o.includes('/') ? [o.slice(o.indexOf('/') + 1)] : [])),
				users: owners.flatMap(o => (o.startsWith('@') && !o.includes('/') ? [o.slice(1)] : [])),
			},
		})
	}
	return rules
}

// Last matching rule wins, as on GitHub. No owners means the path is explicitly unowned.
export function ownersOf(rules: Rule[], path: string): Owners {
	for (let i = rules.length - 1; i >= 0; i--) {
		if (rules[i].regex.test(path)) return rules[i].owners
	}
	return {teams: [], users: []}
}

function patternToRegex(pattern: string): RegExp {
	let p = pattern
	const dirOnly = p.endsWith('/')
	if (dirOnly) p = p.slice(0, -1)
	const floating = p.startsWith('**/')
	if (floating) p = p.slice(3)
	// A pattern without a slash matches a basename at any depth; one with a slash is anchored to the root
	const anchored = !floating && (p.startsWith('/') || p.includes('/'))
	if (p.startsWith('/')) p = p.slice(1)

	let re = ''
	for (let i = 0; i < p.length; i++) {
		const c = p[i]
		if (c === '*') {
			if (p[i + 1] === '*') {
				re += p[i + 2] === '/' ? '(?:.*/)?' : '.*'
				i += p[i + 2] === '/' ? 2 : 1
			} else {
				re += '[^/]*'
			}
		} else if (c === '?') {
			re += '[^/]'
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		}
	}
	const prefix = anchored ? '^' : '(?:^|/)'
	const suffix = dirOnly ? '/' : '(?:/|$)'
	return new RegExp(`${prefix}${re}${suffix}`)
}
