import test from 'node:test';
import assert from 'node:assert/strict';
import { extractMailLinks } from '../src/mail-links.ts';

test('HTML-only button destinations survive a multipart plain-text alternative and decode attributes', () => {
  assert.deepEqual(extractMailLinks(`<a href="https://www.ablesci.com/assist/detail?id=Template123&amp;from=mail">查看这条求助</a><a href='https://www.ablesci.com/assist/detail?id=Template123&amp;from=mail'>重复</a><a href=https://example.com/&#x61;>其他链接</a>`), ['https://www.ablesci.com/assist/detail?id=Template123&from=mail', 'https://example.com/a']);
});

test('link metadata is bounded and skips executable, hidden and credential-bearing destinations', () => {
  const html = `<script>"<a href='https://example.com/script'>x</a>"</script><!-- <a href="https://example.com/comment">x</a> --><a data-href="https://example.com/data">x</a><a href="javascript:alert(1)">x</a><a href="https://user:pass@example.com/">x</a><a href="https://example.com/${'x'.repeat(2050)}">x</a>`;
  assert.deepEqual(extractMailLinks(html), []);
  assert.equal(extractMailLinks(Array.from({ length: 40 }, (_, i) => `<a href="https://example.com/${i}">x</a>`).join('')).length, 32);
});
