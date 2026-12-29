export interface RobotsTxtVerdict {
    allowed: boolean;
    uaLine?: string;
    ruleLine?: string;
}

interface RobotsRule {
    allow: boolean;
    value: string;
    line: string;
}

interface RobotsGroup {
    agents: Set<string>;
    uaLine: string;
    rules: RobotsRule[];
}

function escapeRegExp(text: string) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ruleMatches(value: string, path: string) {
    const anchored = value.endsWith('$');
    const core = anchored ? value.slice(0, -1) : value;
    const pattern = core.split('*').map(escapeRegExp).join('.*');
    return new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(path);
}

/**
 * Evaluate robots.txt rules for one user-agent token, following RFC 9309:
 * a group naming the token takes precedence over `*` groups, the longest
 * matching rule wins, and `Allow` wins a tie. Empty rules match nothing.
 */
export function evaluateRobotsTxt(robotTxt: string, url: URL, inputMyUa = '*'): RobotsTxtVerdict {
    const myUa = inputMyUa.trim().toLowerCase() || '*';
    const groups: RobotsGroup[] = [];
    let current: RobotsGroup | undefined;

    for (const line of robotTxt.split(/\r?\n/g)) {
        const trimmed = line.split('#')[0].trim();
        if (!trimmed) {
            continue;
        }
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx < 0) {
            continue;
        }
        const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
        const value = trimmed.slice(colonIdx + 1).trim();

        if (key === 'user-agent') {
            if (!current || current.rules.length) {
                current = { agents: new Set(), uaLine: line, rules: [] };
                groups.push(current);
            }
            if (value) {
                current.agents.add(value.toLowerCase());
            }
            continue;
        }

        if ((key === 'allow' || key === 'disallow') && current && value) {
            current.rules.push({ allow: key === 'allow', value, line });
        }
    }

    const specific = myUa === '*' ? [] : groups.filter((g) => g.agents.has(myUa));
    const applicable = specific.length ? specific : groups.filter((g) => g.agents.has('*'));
    const path = `${url.pathname}${url.search}`;

    let best: { length: number; allow: boolean; uaLine: string; ruleLine: string; } | undefined;
    for (const group of applicable) {
        for (const rule of group.rules) {
            if (!ruleMatches(rule.value, path)) {
                continue;
            }
            const length = rule.value.replace(/[*$]/g, '').length;
            if (!best || length > best.length || (length === best.length && rule.allow && !best.allow)) {
                best = { length, allow: rule.allow, uaLine: group.uaLine, ruleLine: rule.line };
            }
        }
    }

    if (best && !best.allow) {
        return { allowed: false, uaLine: best.uaLine, ruleLine: best.ruleLine };
    }
    return { allowed: true };
}
