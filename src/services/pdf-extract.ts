import { singleton } from 'tsyringe';
import _ from 'lodash';
import { TextItem } from 'pdfjs-dist/types/src/display/api';
import { AsyncService } from 'civkit/async-service';
import { GlobalLogger } from './logger';
import dayjs from 'dayjs';
import type { PDFDocumentLoadingTask } from 'pdfjs-dist';
import path from 'path';
import { AsyncLocalContext } from './async-context';
import { CanvasService } from './canvas';
import { writeFile } from 'fs/promises';
import { pathToFileURL } from 'url';
const utc = require('dayjs/plugin/utc');  // Import the UTC plugin
dayjs.extend(utc);  // Extend dayjs with the UTC plugin
const timezone = require('dayjs/plugin/timezone');
dayjs.extend(timezone);

const pPdfjs = import('pdfjs-dist/legacy/build/pdf.mjs');
const nodeCmapUrl = path.resolve(require.resolve('pdfjs-dist'), '../../cmaps') + '/';
// const standardFontsUrl = path.resolve(require.resolve('pdfjs-dist'), '../../standard_fonts') + '/';

function stdDev(numbers: number[]) {
    const mean = _.mean(numbers);
    const squareDiffs = numbers.map((num) => Math.pow(num - mean, 2));
    const avgSquareDiff = _.mean(squareDiffs);
    return Math.sqrt(avgSquareDiff);
}

function isRotatedByAtLeast35Degrees(transform?: [number, number, number, number, number, number]): boolean {
    if (!transform) {
        return false;
    }
    const [a, b, c, d, _e, _f] = transform;

    // Calculate the rotation angles using arctan(b/a) and arctan(-c/d)
    const angle1 = Math.atan2(b, a) * (180 / Math.PI); // from a, b
    const angle2 = Math.atan2(-c, d) * (180 / Math.PI); // from c, d

    // Either angle1 or angle2 can be used to determine the rotation, they should be equivalent
    const rotationAngle1 = Math.abs(angle1);
    const rotationAngle2 = Math.abs(angle2);

    // Check if the absolute rotation angle is greater than or equal to 35 degrees
    return rotationAngle1 >= 35 || rotationAngle2 >= 35;
}


export interface ExtractedPDF {
    meta?: Record<string, any>;
    content: string;
    text: string;
    cached?: boolean;
}

@singleton()
export class PDFExtractor extends AsyncService {

    logger = this.globalLogger.child({ service: this.constructor.name });
    pdfjs!: Awaited<typeof pPdfjs>;

    cacheRetentionMs = 1000 * 3600 * 24 * 7;

    constructor(
        protected globalLogger: GlobalLogger,
        protected asyncLocalContext: AsyncLocalContext,
        protected canvasService: CanvasService,
    ) {
        super(...arguments);
    }

    override async init() {
        await this.dependencyReady();
        this.pdfjs = await pPdfjs;

        this.emit('ready');
    }

    isDataUrl(url: string) {
        return url.startsWith('data:');
    }

    parseDataUrl(url: string) {
        const protocol = url.slice(0, url.indexOf(':'));
        const contentType = url.slice(url.indexOf(':') + 1, url.indexOf(';'));
        const data = url.slice(url.indexOf(',') + 1);
        if (protocol !== 'data' || !data) {
            throw new Error('Invalid data URL');
        }

        if (contentType !== 'application/pdf') {
            throw new Error('Invalid data URL type');
        }

        return {
            type: contentType,
            data: data
        };
    }

    calcArticleHeightsStats(textItems: TextItem[][]) {
        const articleCharHeights: number[] = [];
        for (const textItem of textItems.flat()) {
            if (textItem.height) {
                articleCharHeights.push(...Array(textItem.str.length).fill(textItem.height));
            }
        }

        return {
            articleAvgHeight: _.mean(articleCharHeights),
            articleStdDevHeight: stdDev(articleCharHeights)
        };
    }

    digestTextItems(textItems: TextItem[][], options?: ReturnType<typeof this.calcArticleHeightsStats>) {
        const { articleAvgHeight, articleStdDevHeight } = options || this.calcArticleHeightsStats(textItems);

        // const articleMedianHeight = articleCharHeights.sort()[Math.floor(articleCharHeights.length / 2)];
        const mdOps: Array<{
            text: string;
            op?: 'new' | 'append';
            mode: 'h1' | 'h2' | 'p' | 'appendix' | 'space';
        }> = [];

        const rawChunks: string[] = [];

        let op: 'append' | 'new' = 'new';
        let mode: 'h1' | 'h2' | 'p' | 'space' | 'appendix' = 'p';
        for (const pageTextItems of textItems) {
            const charHeights = [];
            for (const textItem of pageTextItems as TextItem[]) {
                if (textItem.height) {
                    charHeights.push(...Array(textItem.str.length).fill(textItem.height));
                }
                rawChunks.push(`${textItem.str || ''}${textItem.hasEOL ? '\n' : ''}`);
            }

            const avgHeight = _.mean(charHeights);
            const stdDevHeight = stdDev(charHeights);
            // const medianHeight = charHeights.sort()[Math.floor(charHeights.length / 2)];

            for (const textItem of pageTextItems) {
                if (textItem.height > articleAvgHeight + 3 * articleStdDevHeight) {
                    mode = 'h1';
                } else if (textItem.height > articleAvgHeight + 2 * articleStdDevHeight) {
                    mode = 'h2';
                } else if (textItem.height && textItem.height < avgHeight - stdDevHeight) {
                    mode = 'appendix';
                } else if (textItem.height) {
                    mode = 'p';
                } else {
                    mode = 'space';
                }

                if (isRotatedByAtLeast35Degrees(textItem.transform as any)) {
                    mode = 'appendix';
                }

                mdOps.push({
                    op,
                    mode,
                    text: textItem.str
                });

                if (textItem.hasEOL && !textItem.str) {
                    op = 'new';
                } else {
                    op = 'append';
                }
            }
        }

        const mdChunks = [];
        const appendixChunks = [];
        mode = 'space';
        for (const x of mdOps) {
            const previousMode: string = mode;
            const changeToMdChunks = [];

            const isNewStart = x.mode !== 'space' && (x.op === 'new' || (previousMode === 'appendix' && x.mode !== previousMode));

            if (isNewStart) {
                switch (x.mode) {
                    case 'h1': {
                        changeToMdChunks.push(`\n\n# `);
                        mode = x.mode;
                        break;
                    }

                    case 'h2': {
                        changeToMdChunks.push(`\n\n## `);
                        mode = x.mode;
                        break;
                    }

                    case 'p': {
                        changeToMdChunks.push(`\n\n`);
                        mode = x.mode;
                        break;
                    }

                    case 'appendix': {
                        mode = x.mode;
                        appendixChunks.push(`\n\n`);
                        break;
                    }

                    default: {
                        break;
                    }
                }
            } else {
                if (x.mode === 'appendix' && appendixChunks.length) {
                    const lastChunk = appendixChunks[appendixChunks.length - 1];
                    if (!lastChunk.match(/(\s+|-)$/) && lastChunk.length !== 1) {
                        appendixChunks.push(' ');
                    }
                } else if (mdChunks.length) {
                    const lastChunk = mdChunks[mdChunks.length - 1];
                    if (!lastChunk.match(/(\s+|-)$/) && lastChunk.length !== 1) {
                        changeToMdChunks.push(' ');
                    }
                }
            }

            if (x.text) {
                if (x.mode == 'appendix') {
                    if (appendixChunks.length || isNewStart) {
                        appendixChunks.push(x.text);
                    } else {
                        changeToMdChunks.push(x.text);
                    }
                } else {
                    changeToMdChunks.push(x.text);
                }
            }

            if (isNewStart && x.mode !== 'appendix' && appendixChunks.length) {
                const appendix = appendixChunks.join('').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((x) => `> ${x}`).join('\n');
                changeToMdChunks.unshift(appendix);
                changeToMdChunks.unshift(`\n\n`);
                appendixChunks.length = 0;
            }

            if (x.mode === 'space' && changeToMdChunks.length) {
                changeToMdChunks.length = 1;
            }
            if (changeToMdChunks.length) {
                mdChunks.push(...changeToMdChunks);
            }
        }

        if (mdChunks.length) {
            mdChunks[0] = mdChunks[0].trimStart();
        }

        return { content: mdChunks.join(''), text: rawChunks.join('') } as ExtractedPDF;
    }

    async extract(url: string | URL) {
        let loadingTask: PDFDocumentLoadingTask;

        if (typeof url === 'string' && this.isDataUrl(url)) {
            const { data } = this.parseDataUrl(url);
            const binary = Uint8Array.from(Buffer.from(data, 'base64'));
            loadingTask = this.pdfjs.getDocument({
                data: binary,
                // disableFontFace: true,
                useSystemFonts: true,
                verbosity: 0,
                cMapUrl: nodeCmapUrl,
                // standardFontDataUrl: standardFontsUrl,
            });
        } else {
            loadingTask = this.pdfjs.getDocument({
                url,
                // disableFontFace: true,
                useSystemFonts: true,
                verbosity: 0,
                cMapUrl: nodeCmapUrl,
                // standardFontDataUrl: standardFontsUrl,
            });
        }


        let doc: Awaited<typeof loadingTask.promise> | undefined;
        try {
            doc = await loadingTask.promise;
            const meta = await doc.getMetadata();

            const textItems: TextItem[][] = [];

            for (const pg of _.range(0, doc.numPages)) {
                const page = await doc.getPage(pg + 1);
                try {
                    const textContent = await page.getTextContent({ includeMarkedContent: true });
                    textItems.push((textContent.items as TextItem[]));
                } finally {
                    page.cleanup();
                }
            }

            return { meta: meta.info as Record<string, any>, ...this.digestTextItems(textItems) } as ExtractedPDF;
        } finally {
            await doc?.destroy().catch(() => undefined);
            await loadingTask.destroy().catch(() => undefined);
        }
    }

    async extractRendered(filePath: string, targetPath: string, pagesBeingRendered: number[] | Set<number> = [1, 2, 3]) {
        const fileUrl = pathToFileURL(filePath).href;

        const pageRenderSet = new Set(pagesBeingRendered);

        const loadingTask = this.pdfjs.getDocument({
            url: fileUrl,
            // disableFontFace: true,
            useSystemFonts: true,
            verbosity: 0,
            cMapUrl: nodeCmapUrl,
        });


        let doc: Awaited<typeof loadingTask.promise> | undefined;
        try {
            doc = await loadingTask.promise;
            const meta = await doc.getMetadata();

            const vecs: {
                page: number;
                width?: number;
                height?: number;
                pngPath?: string;
                textItems: TextItem[];
            }[] = [];

            for (const pg of _.range(0, doc.numPages)) {
                const pn = pg + 1;
                const page = await doc.getPage(pn);
                try {
                    const mixin: Partial<typeof vecs[number]> = {};
                    if (pageRenderSet.has(pn)) {
                        const viewport = page.getViewport({ scale: 2, });
                        const canvas = this.canvasService.canvas.createCanvas(viewport.width, viewport.height);
                        const c2d = canvas.getContext('2d');
                        await page.render({
                            // @ts-ignore
                            canvasContext: c2d,
                            viewport: viewport,
                        }).promise;
                        const pngBuffer = canvas.toBuffer('image/png');
                        const fPath = path.join(targetPath, `_${pn}.png`);
                        await writeFile(fPath, pngBuffer, { flush: true });
                        Object.assign(mixin, {
                            width: viewport.width,
                            height: viewport.height,
                            pngPath: fPath,
                        });
                    }

                    const textContent = await page.getTextContent({ includeMarkedContent: true });
                    const vec = {
                        ...mixin,
                        page: pn,
                        textItems: textContent.items as TextItem[],
                    };
                    vecs.push(vec);
                } finally {
                    page.cleanup();
                }
            }

            const textItems = vecs.map((x) => x.textItems);
            const articleStats = this.calcArticleHeightsStats(textItems);

            return {
                ...this.digestTextItems(textItems, articleStats),
                meta: meta.info as Record<string, any>,
                pages: vecs.map((x) => {
                    return {
                        ...this.digestTextItems([x.textItems], articleStats),
                        ...x,
                    };
                })
            };
        } finally {
            await doc?.destroy().catch(() => undefined);
            await loadingTask.destroy().catch(() => undefined);
        }
    }

    parsePdfDate(pdfDate: string | undefined) {
        if (!pdfDate) {
            return undefined;
        }
        // Remove the 'D:' prefix
        const cleanedDate = pdfDate.slice(2);

        // Define the format without the timezone part first
        const dateTimePart = cleanedDate.slice(0, 14);
        const timezonePart = cleanedDate.slice(14);

        // Construct the full date string in a standard format
        const formattedDate = `${dateTimePart}${timezonePart.replace("'", "").replace("'", "")}`;

        // Parse the date with timezone
        const parsedDate = dayjs(formattedDate, "YYYYMMDDHHmmssZ");

        const date = parsedDate.toDate();

        if (!date.valueOf()) {
            return undefined;
        }

        return date;
    }
}
