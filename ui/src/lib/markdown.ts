/**
 * A small Markdown reader for dashboard text. It returns a tree that the page
 * draws as elements, so there is no HTML string anywhere for a feed's text to
 * break out of: a tag in the source shows as the characters typed.
 *
 * Covers headings, paragraphs, nested lists, quotes, code, rules, bold,
 * italic, strikethrough, links (http(s), or "#/..." within the dashboard) and
 * tables. Images aren't covered.
 */

export type Inline =
	| { kind: 'text' | 'code'; text: string }
	| { kind: 'strong' | 'em' | 'del'; children: Inline[] }
	| { kind: 'link'; url: string; children: Inline[] }
	| { kind: 'break' };

export type Block =
	| { kind: 'heading'; level: number; children: Inline[] }
	| { kind: 'para'; children: Inline[] }
	| { kind: 'code'; text: string }
	| { kind: 'quote'; children: Block[] }
	| { kind: 'list'; ordered: boolean; start: number; items: Block[][] }
	| { kind: 'table'; head: Inline[][]; rows: Inline[][][] }
	| { kind: 'rule' };

/** Deeper nesting than this is drawn as plain text. */
const MAX_DEPTH = 8;

export function isSafeLink(url: string): boolean {
	return /^https?:\/\/\S+$/i.test(url) || /^#\/\S*$/.test(url);
}

const ITEM = /^(\s*)(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/;
const RULE = /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/;

/** A table row's cells. `\|` is a bar that doesn't end one. */
function cells(line: string): string[] {
	const parts = line.trim().replace(/^\|/, '').split(/(?<!\\)\|/);
	if (parts.length > 1 && parts.at(-1)?.trim() === '') parts.pop();
	return parts.map((part) => part.trim().replaceAll('\\|', '|'));
}

/** A row with bars, over a rule (`|---|:--:|`) with as many columns. */
function startsTable(lines: string[], i: number): boolean {
	const rule = lines[i + 1];
	if (!lines[i].includes('|') || !rule?.includes('|')) return false;
	const marks = cells(rule);
	return marks.every((mark) => /^:?-+:?$/.test(mark)) && cells(lines[i]).length === marks.length;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

export function parseMarkdown(source: string): Block[] {
	return blocks(source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), 0);
}

function blocks(lines: string[], depth: number): Block[] {
	const out: Block[] = [];
	if (depth > MAX_DEPTH) return [{ kind: 'para', children: [{ kind: 'text', text: lines.join('\n') }] }];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (line.trim() === '') {
			i++;
			continue;
		}
		const fence = FENCE.exec(line)?.[1];
		if (fence) {
			const body: string[] = [];
			for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence); i++) body.push(lines[i]);
			i++;
			out.push({ kind: 'code', text: body.join('\n') });
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			out.push({ kind: 'heading', level: heading[1].length, children: inline(heading[2]) });
			i++;
			continue;
		}
		if (RULE.test(line)) {
			out.push({ kind: 'rule' });
			i++;
			continue;
		}
		if (line.trimStart().startsWith('>')) {
			const body: string[] = [];
			for (; i < lines.length && lines[i].trimStart().startsWith('>'); i++) body.push(lines[i].trimStart().replace(/^> ?/, ''));
			out.push({ kind: 'quote', children: blocks(body, depth + 1) });
			continue;
		}
		const first = ITEM.exec(line);
		if (first) {
			const base = first[1].length;
			const ordered = first[2] !== undefined;
			const items: string[][] = [];
			for (; i < lines.length; i++) {
				const item = ITEM.exec(lines[i]);
				if (item && item[1].length <= base) {
					if ((item[2] !== undefined) !== ordered || item[1].length < base) break;
					items.push([item[3]]);
				} else if (lines[i].trim() === '') {
					// A blank line stays in the list only if more of it follows.
					const next = lines[i + 1];
					if (!next || (indentOf(next) <= base && !ITEM.test(next))) break;
					items.at(-1)?.push('');
				} else if (indentOf(lines[i]) > base || !startsBlock(lines[i])) {
					// Keep the nesting, less this item's own indent.
					items.at(-1)?.push(lines[i].slice(Math.min(indentOf(lines[i]), base + 2)));
				} else break;
			}
			out.push({ kind: 'list', ordered, start: Number(first[2] ?? 1), items: items.map((body) => blocks(body, depth + 1)) });
			continue;
		}
		if (startsTable(lines, i)) {
			const head = cells(line);
			const rows: Inline[][][] = [];
			for (i += 2; i < lines.length && lines[i].includes('|'); i++) {
				const row = cells(lines[i]);
				rows.push(head.map((_, column) => inline(row[column] ?? '')));
			}
			out.push({ kind: 'table', head: head.map((cell) => inline(cell)), rows });
			continue;
		}
		const body = [line.trimStart()];
		for (i++; i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i]) && !startsTable(lines, i); i++) body.push(lines[i].trimStart());
		out.push({ kind: 'para', children: inline(body.join('\n')) });
	}
	return out;
}

function startsBlock(line: string): boolean {
	return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || line.trimStart().startsWith('>');
}

// Tried in this order wherever the text has got to.
const INLINE =
	/`([^`\n]+)`|\[([^\][\n]{1,300})\]\(([^()\s]{1,2000})\)|\*\*(?=\S)([^\n]{1,2000}?\S)\*\*|~~(?=\S)([^\n]{1,2000}?\S)~~|\*(?=[^\s*])([^*\n]{1,2000}?)\*|(?<![\w])_(?=\S)([^_\n]{1,2000}?)_(?![\w])|(https?:\/\/[^\s<>()]{1,2000}[^\s<>().,;:!?'"])|( {2,}\n)/g;

export function inline(source: string, depth = 0): Inline[] {
	const out: Inline[] = [];
	const text = (value: string) => {
		if (value) out.push({ kind: 'text', text: value });
	};
	if (depth > MAX_DEPTH) return [{ kind: 'text', text: source }];
	let at = 0;
	for (const m of source.matchAll(INLINE)) {
		text(source.slice(at, m.index));
		at = m.index + m[0].length;
		const [whole, code, label, url, strong, del, star, under, bare, brk] = m;
		if (code !== undefined) out.push({ kind: 'code', text: code });
		else if (label !== undefined) {
			if (isSafeLink(url)) out.push({ kind: 'link', url, children: inline(label, depth + 1) });
			else text(whole);
		} else if (strong !== undefined) out.push({ kind: 'strong', children: inline(strong, depth + 1) });
		else if (del !== undefined) out.push({ kind: 'del', children: inline(del, depth + 1) });
		else if (star !== undefined || under !== undefined) out.push({ kind: 'em', children: inline(star ?? under, depth + 1) });
		else if (bare !== undefined) out.push({ kind: 'link', url: bare, children: [{ kind: 'text', text: bare }] });
		else if (brk !== undefined) out.push({ kind: 'break' });
	}
	text(source.slice(at));
	return out;
}
