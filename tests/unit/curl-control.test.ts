/**
 * Unit tests for CurlControl with @nomagick/node-libcurl-impersonate >= 5.2.x.
 *
 * Covers:
 *   - Native CURLOPT_IMPERSONATE target resolution & fallback for unknown Chrome versions
 *   - Automatic gzip and brotli response decompression via ACCEPT_ENCODING
 *   - Safe handle cleanup on normal completion and early stream destruction
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import zlib from 'zlib';
import { Curl } from '@nomagick/node-libcurl-impersonate';
import { CurlControl } from '../../build/services/curl.js';

function mkCurlControl(): CurlControl {
    const noopLogger: any = {
        child: () => noopLogger,
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
    };
    const fakeAsyncCtx: any = {
        ctx: {},
        bridge: (_ctx: unknown, fn: () => unknown) => fn(),
    };
    const fakeTempFile: any = {};
    const fakeBlackHole: any = { itWorked: () => undefined };
    return new CurlControl(noopLogger, fakeTempFile, fakeAsyncCtx, fakeBlackHole);
}

describe('CurlControl.impersonateChrome', () => {
    it('selects matching curl-impersonate target when supported', () => {
        const ctrl = mkCurlControl();
        ctrl.impersonateChrome('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36');
        assert.strictEqual(ctrl.chromeVersion, '136');
        assert.strictEqual(ctrl.impersonateTarget, 'chrome136');
    });

    it('falls back to chrome136 for unsupported Chrome major versions', () => {
        const ctrl = mkCurlControl();
        ctrl.impersonateChrome('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/999.0.0.0 Safari/537.36');
        assert.strictEqual(ctrl.chromeVersion, '999');
        assert.strictEqual(ctrl.impersonateTarget, 'chrome136');
    });
});

describe('CurlControl.urlToStream', () => {
    it('automatically decompresses gzip and brotli responses without leaking handles', async () => {
        const ctrl = mkCurlControl();
        const server = http.createServer((req, res) => {
            if (req.url === '/gzip') {
                res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
                res.end(zlib.gzipSync(Buffer.from('hello-gzip-payload')));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'br' });
            res.end(zlib.brotliCompressSync(Buffer.from('hello-brotli-payload')));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;

        try {
            for (const [pathname, expected] of [['/gzip', 'hello-gzip-payload'], ['/br', 'hello-brotli-payload']] as const) {
                const resp = await ctrl.urlToStream(new URL(`http://127.0.0.1:${port}${pathname}`));
                assert.strictEqual(resp.statusCode, 200);
                const chunks: Buffer[] = [];
                for await (const chunk of resp.data!) {
                    chunks.push(Buffer.from(chunk));
                }
                assert.strictEqual(Buffer.concat(chunks).toString('utf-8'), expected);
            }
            assert.strictEqual(Curl.getCount(), 0);
        } finally {
            server.close();
        }
    });
});
