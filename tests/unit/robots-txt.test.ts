import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRobotsTxt } from '../../build/utils/robots-txt.js';

function allowed(robotTxt: string, url: string, ua = '*') {
    return evaluateRobotsTxt(robotTxt, new URL(url), ua).allowed;
}

describe('evaluateRobotsTxt', () => {
    it('does not let an empty Disallow mask later rules', () => {
        const txt = 'User-agent: *\nDisallow:\nDisallow: /private/';
        assert.equal(allowed(txt, 'https://example.com/private/page'), false);
        assert.equal(allowed(txt, 'https://example.com/public/page'), true);
    });

    it('applies the longest matching rule regardless of order', () => {
        const allowFirst = 'User-agent: *\nAllow: /\nDisallow: /private/';
        const disallowFirst = 'User-agent: *\nDisallow: /private/\nAllow: /';
        assert.equal(allowed(allowFirst, 'https://example.com/private/page'), false);
        assert.equal(allowed(disallowFirst, 'https://example.com/private/page'), false);
    });

    it('lets a longer Allow carve out part of a Disallow', () => {
        const txt = 'User-agent: *\nDisallow: /private/\nAllow: /private/public/';
        assert.equal(allowed(txt, 'https://example.com/private/public/page'), true);
        assert.equal(allowed(txt, 'https://example.com/private/secret'), false);
    });

    it('lets Allow win a tie', () => {
        const txt = 'User-agent: *\nDisallow: /page\nAllow: /page';
        assert.equal(allowed(txt, 'https://example.com/page'), true);
    });

    it('supports * wildcards and the $ end anchor, including the query', () => {
        const txt = 'User-agent: *\nDisallow: /*.pdf$';
        assert.equal(allowed(txt, 'https://example.com/report.pdf'), false);
        assert.equal(allowed(txt, 'https://example.com/report.pdf?download=1'), true);
    });

    it('prefers a group naming the agent over the * group', () => {
        const txt = [
            'User-agent: *',
            'Disallow: /',
            '',
            'User-agent: Googlebot',
            'Disallow: /only-google/',
        ].join('\n');
        assert.equal(allowed(txt, 'https://example.com/other', 'Googlebot'), true);
        assert.equal(allowed(txt, 'https://example.com/only-google/page', 'Googlebot'), false);
        assert.equal(allowed(txt, 'https://example.com/other', 'OtherBot'), false);
    });

    it('ignores inline comments', () => {
        const txt = 'User-agent: * # everyone\nDisallow: /private/ # keep out';
        assert.equal(allowed(txt, 'https://example.com/private/page'), false);
    });
});
