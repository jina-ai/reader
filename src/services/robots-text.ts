import { singleton } from 'tsyringe';
import { URL } from 'url';
import { AssertionFailureError, DownstreamServiceFailureError, ResourcePolicyDenyError } from 'civkit/civ-rpc';
import { AsyncService } from 'civkit/async-service';
import { HashManager } from 'civkit/hash';
import { marshalErrorLike } from 'civkit/lang';

import { GlobalLogger } from './logger';
import { Threaded } from '../services/threaded';
import { StorageLayer } from '../db/noop-storage';
import { evaluateRobotsTxt } from '../utils/robots-txt';


export const md5Hasher = new HashManager('md5', 'hex');

@singleton()
export class RobotsTxtService extends AsyncService {

    logger = this.globalLogger.child({ service: this.constructor.name });

    constructor(
        protected globalLogger: GlobalLogger,
        protected storageLayer: StorageLayer,
    ) {
        super(...arguments);
    }

    override async init() {
        await this.dependencyReady();
        this.emit('ready');
    }

    async getCachedRobotTxt(origin: string) {
        const digest = md5Hasher.hash(origin.toLowerCase());
        const cacheLoc = `robots-txt/${digest}`;
        let buff;
        buff = await this.storageLayer.readFile(cacheLoc).catch(() => undefined);
        if (buff) {
            return buff.toString();
        }

        const r = await fetch(new URL('robots.txt', origin).href, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) {
            throw new DownstreamServiceFailureError(`Failed to fetch robots.txt from ${origin}: ${r.status} ${r.statusText}`);
        }
        buff = Buffer.from(await r.arrayBuffer());

        this.storageLayer.storeFile(cacheLoc, buff, {
            'Content-Type': 'text/plain'
        }).catch((err) => {
            this.logger.warn(`Failed to save robots.txt to cache: ${err}`, { err: marshalErrorLike(err) });
        });

        return buff.toString();
    }

    @Threaded()
    async assertAccessAllowed(url: URL, inputMyUa = '*') {
        let robotTxt: string = '';
        try {
            robotTxt = await this.getCachedRobotTxt(url.origin);
        } catch (err) {
            if (err instanceof DownstreamServiceFailureError || err instanceof TypeError) {
                // Remote server is reachable but cannot provide a robot.txt; this is treated as public access
                return true;
            }
            throw new AssertionFailureError(`Failed to load robots.txt from ${url.origin}: ${err}`);
        }
        const verdict = evaluateRobotsTxt(robotTxt, url, inputMyUa);
        if (!verdict.allowed) {
            throw new ResourcePolicyDenyError(`Access to ${url.href} is disallowed by site robots.txt: For ${verdict.uaLine}, ${verdict.ruleLine}`);
        }

        return true;
    }

}
