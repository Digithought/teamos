import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarkdown } from './markdown.ts';

const text = (nodes) => nodes.map((n) => n.text ?? text(n.children ?? [])).join('');
const kinds = (source) => parseMarkdown(source).map((b) => b.kind);

test('the usual blocks', () => {
	assert.deepEqual(kinds('# Title\n\nSome text\nwrapped\n\n- one\n- two\n\n> said\n\n---\n\n```\n- not a list\n```'), [
		'heading', 'para', 'list', 'quote', 'rule', 'code',
	]);
	const [list] = parseMarkdown('1. one\n   - inner\n2. two');
	assert.equal(list.ordered, true);
	assert.equal(list.items.length, 2);
	assert.deepEqual(list.items[0].map((b) => b.kind), ['para', 'list']);
});

test('inline marks', () => {
	const [{ children }] = parseMarkdown('a **bold _both_** `x*y*` [site](https://example.com/a) and snake_case_name');
	assert.deepEqual(children.map((c) => c.kind), ['text', 'strong', 'text', 'code', 'text', 'link', 'text']);
	assert.equal(children.at(-1).text, ' and snake_case_name');
	assert.equal(parseMarkdown('see https://example.com/a.')[0].children[1].url, 'https://example.com/a');
});

test('tables', () => {
	const [para, table, after] = parseMarkdown('Limits:\n| Plan | We show |\n|---|:--:|\n| **Free** | 25 |\n| a \\| b |\n\nEnd');
	assert.deepEqual([para.kind, table.kind, after.kind], ['para', 'table', 'para']);
	assert.deepEqual(table.head.map(text), ['Plan', 'We show']);
	assert.deepEqual(table.rows.map((row) => row.map(text)), [['Free', '25'], ['a | b', '']]);
	assert.equal(table.rows[0][0][0].kind, 'strong');
	for (const source of ['a | b\nc | d', 'a | b\n---', '| a | b |\n|---|']) {
		assert.ok(parseMarkdown(source).every((b) => b.kind !== 'table'), source);
	}
});

test('HTML and unsafe links stay as text', () => {
	const [para] = parseMarkdown('<img src=x onerror=alert(1)>');
	assert.deepEqual(para.children, [{ kind: 'text', text: '<img src=x onerror=alert(1)>' }]);
	for (const url of ['javascript:1', 'data:text/html,x', '//evil.example', 'JaVaScRiPt:1', '/api/members']) {
		const [{ children }] = parseMarkdown(`[x](${url})`);
		assert.ok(children.every((c) => c.kind === 'text'), url);
		assert.equal(text(children), `[x](${url})`);
	}
});

test('hostile input is read quickly', () => {
	const sources = [
		'*'.repeat(40_000), '['.repeat(40_000), '**a'.repeat(13_000), '_a '.repeat(13_000), '> '.repeat(20_000), '`'.repeat(40_000),
		'- '.repeat(20_000), 'https://'.repeat(5_000), '~~a'.repeat(13_000), ' '.repeat(40_000), '- - - x'.repeat(5_000), '#'.repeat(3) + ' #'.repeat(20_000),
		`a|b\n|-${' '.repeat(40_000)}x`, `a|b\n${'|-'.repeat(20_000)}`, 'a|b\n'.repeat(10_000),
	];
	for (const source of sources) {
		const started = performance.now();
		parseMarkdown(source);
		const took = performance.now() - started;
		assert.ok(took < 1500, `${source.slice(0, 12)}... took ${Math.round(took)} ms`);
	}
});
