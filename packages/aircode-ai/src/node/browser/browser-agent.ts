import * as fs from 'fs';
import { BrowserState } from '../../common/aircode-protocol';
import { ToolDefinition } from '../ai/provider';

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string
) => Promise<Record<string, unknown>>;

export const BROWSER_TOOLS: ToolDefinition[] = [
    {
        name: 'browser_open',
        description: 'Open a visible live browser window and navigate to a URL.',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'Full URL to open (e.g. https://example.com)' },
            },
            required: ['url'],
        },
    },
    {
        name: 'browser_read_page',
        description: 'Read the current page title, URL, visible text, and clickable elements.',
        parameters: {
            type: 'object',
            properties: {},
        },
    },
    {
        name: 'browser_click',
        description: 'Move the visible mouse cursor to an element (CSS selector or visible text) and click it.',
        parameters: {
            type: 'object',
            properties: {
                target: { type: 'string', description: 'CSS selector or visible button/link text to click' },
            },
            required: ['target'],
        },
    },
    {
        name: 'browser_type',
        description: 'Click an input element and type text into it.',
        parameters: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: 'CSS selector of the input/textarea' },
                text: { type: 'string', description: 'Text to type' },
                submit: { type: 'boolean', description: 'Press Enter after typing' },
            },
            required: ['selector', 'text'],
        },
    },
    {
        name: 'browser_scroll',
        description: 'Scroll the live browser page up or down.',
        parameters: {
            type: 'object',
            properties: {
                direction: { type: 'string', description: '"down" or "up"' },
            },
            required: ['direction'],
        },
    },
];

interface PuppeteerPage {
    goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
    url: () => string;
    title: () => Promise<string>;
    evaluate: <T>(fn: (...args: unknown[]) => T, ...args: unknown[]) => Promise<T>;
    mouse: {
        move: (x: number, y: number, opts?: { steps?: number }) => Promise<void>;
        click: (x: number, y: number) => Promise<void>;
    };
    keyboard: {
        type: (text: string, opts?: { delay?: number }) => Promise<void>;
        press: (key: string) => Promise<void>;
    };
    isClosed: () => boolean;
}

interface PuppeteerBrowser {
    newPage: () => Promise<PuppeteerPage>;
    pages: () => Promise<PuppeteerPage[]>;
    close: () => Promise<void>;
    connected: boolean;
}

export class BrowserAgent {
    private browser: PuppeteerBrowser | undefined;
    private page: PuppeteerPage | undefined;
    private paused = false;
    private pauseResolvers: Array<() => void> = [];

    private findBrowserExecutable(): string {
        const candidates = [
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ];
        const found = candidates.find(p => fs.existsSync(p));
        if (!found) {
            throw new Error('Microsoft Edge or Google Chrome executable not found on this PC.');
        }
        return found;
    }

    async getState(): Promise<BrowserState> {
        const open = Boolean(this.browser && this.browser.connected && this.page && !this.page.isClosed());
        if (!open || !this.page) {
            return { open: false, paused: this.paused, url: '', title: '' };
        }
        const title = await this.page.title().catch(() => '');
        return { open: true, paused: this.paused, url: this.page.url(), title };
    }

    async setPaused(paused: boolean): Promise<BrowserState> {
        this.paused = paused;
        if (!paused) {
            const resolvers = [...this.pauseResolvers];
            this.pauseResolvers = [];
            resolvers.forEach(r => r());
        }
        return this.getState();
    }

    async close(): Promise<BrowserState> {
        this.paused = false;
        const resolvers = [...this.pauseResolvers];
        this.pauseResolvers = [];
        resolvers.forEach(r => r());
        if (this.browser) {
            await this.browser.close().catch(() => undefined);
            this.browser = undefined;
            this.page = undefined;
        }
        return this.getState();
    }

    private async waitIfPaused(): Promise<void> {
        if (!this.paused) {
            return;
        }
        await new Promise<void>(resolve => {
            this.pauseResolvers.push(resolve);
        });
    }

    private async ensurePage(): Promise<PuppeteerPage> {
        if (this.browser && this.browser.connected && this.page && !this.page.isClosed()) {
            return this.page;
        }
        const puppeteer = (await dynamicImport('puppeteer-core')) as {
            default?: { launch: (opts: Record<string, unknown>) => Promise<PuppeteerBrowser> };
            launch?: (opts: Record<string, unknown>) => Promise<PuppeteerBrowser>;
        };
        const launcher = puppeteer.default?.launch ? puppeteer.default : (puppeteer as { launch: (opts: Record<string, unknown>) => Promise<PuppeteerBrowser> });
        const executablePath = this.findBrowserExecutable();
        this.browser = await launcher.launch({
            executablePath,
            headless: false,
            defaultViewport: null,
            args: ['--start-maximized'],
        });
        const pages = await this.browser.pages();
        this.page = pages[0] || (await this.browser.newPage());
        return this.page;
    }

    private async injectVisualCursor(page: PuppeteerPage): Promise<void> {
        await page.evaluate(() => {
            if (document.getElementById('aircode-visual-cursor')) {
                return;
            }
            const cursor = document.createElement('div');
            cursor.id = 'aircode-visual-cursor';
            cursor.style.cssText = [
                'position: fixed',
                'width: 20px',
                'height: 20px',
                'border-radius: 50%',
                'background: rgba(99, 102, 241, 0.85)',
                'border: 2px solid #ffffff',
                'box-shadow: 0 0 12px rgba(99, 102, 241, 0.9)',
                'pointer-events: none',
                'z-index: 2147483647',
                'transform: translate(-50%, -50%)',
                'transition: left 0.25s ease, top 0.25s ease, transform 0.12s ease',
                'left: 20px',
                'top: 20px',
            ].join(';');
            document.documentElement.appendChild(cursor);
        });
    }

    private async moveCursorAndClick(page: PuppeteerPage, x: number, y: number): Promise<void> {
        await this.injectVisualCursor(page);
        await page.evaluate(
            (cx: unknown, cy: unknown) => {
                const cursor = document.getElementById('aircode-visual-cursor');
                if (cursor) {
                    cursor.style.left = `${cx}px`;
                    cursor.style.top = `${cy}px`;
                    cursor.style.transform = 'translate(-50%, -50%) scale(1.35)';
                    setTimeout(() => {
                        cursor.style.transform = 'translate(-50%, -50%) scale(1)';
                    }, 180);
                }
            },
            x,
            y
        );
        await page.mouse.move(x, y, { steps: 12 });
        await new Promise(r => setTimeout(r, 220));
        await page.mouse.click(x, y);
    }

    async executeTool(
        toolName: string,
        args: Record<string, unknown>
    ): Promise<{ ok: boolean; output: string; summary: string } | undefined> {
        if (!BROWSER_TOOLS.some(t => t.name === toolName)) {
            return undefined;
        }
        await this.waitIfPaused();
        try {
            const page = await this.ensurePage();
            switch (toolName) {
                case 'browser_open': {
                    let url = String(args.url || 'https://google.com').trim();
                    if (!/^https?:\/\//i.test(url)) {
                        url = `https://${url}`;
                    }
                    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
                    await this.injectVisualCursor(page);
                    const title = await page.title().catch(() => '');
                    return {
                        ok: true,
                        output: `Opened ${page.url()} (Title: "${title}")`,
                        summary: `Opened ${page.url()}`,
                    };
                }

                case 'browser_read_page': {
                    const info = await page.evaluate(() => {
                        const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
                        const clickables = Array.from(
                            document.querySelectorAll('a, button, input, textarea, select, [role="button"]')
                        )
                            .slice(0, 40)
                            .map(el => {
                                const tag = el.tagName.toLowerCase();
                                const label =
                                    (el.textContent || '').trim().slice(0, 40) ||
                                    el.getAttribute('placeholder') ||
                                    el.getAttribute('aria-label') ||
                                    el.getAttribute('name') ||
                                    '';
                                const id = el.id ? `#${el.id}` : '';
                                return `${tag}${id}: "${label}"`;
                            });
                        return { title: document.title, url: location.href, text, clickables };
                    });
                    return {
                        ok: true,
                        output: `URL: ${info.url}\nTitle: ${info.title}\n\nElements:\n${info.clickables.join('\n')}\n\nText:\n${info.text}`,
                        summary: `Read page "${info.title || info.url}"`,
                    };
                }

                case 'browser_click': {
                    const target = String(args.target || '').trim();
                    const coords = await page.evaluate((t: unknown) => {
                        const query = String(t);
                        let el: Element | null = null;
                        try {
                            el = document.querySelector(query);
                        } catch {
                            el = null;
                        }
                        if (!el) {
                            const candidates = Array.from(
                                document.querySelectorAll('a, button, input[type="submit"], [role="button"], span, div')
                            );
                            el =
                                candidates.find(c => (c.textContent || '').trim().toLowerCase() === query.toLowerCase()) ||
                                candidates.find(c => (c.textContent || '').toLowerCase().includes(query.toLowerCase())) ||
                                null;
                        }
                        if (!el) {
                            return null;
                        }
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        const rect = el.getBoundingClientRect();
                        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                    }, target);

                    if (!coords) {
                        return { ok: false, output: `Element not found: "${target}"`, summary: `Not found: ${target}` };
                    }
                    await this.moveCursorAndClick(page, coords.x, coords.y);
                    return {
                        ok: true,
                        output: `Clicked "${target}" at (${Math.round(coords.x)}, ${Math.round(coords.y)})`,
                        summary: `Clicked "${target}"`,
                    };
                }

                case 'browser_type': {
                    const selector = String(args.selector || 'input');
                    const text = String(args.text ?? '');
                    const submit = Boolean(args.submit);
                    const coords = await page.evaluate((sel: unknown) => {
                        const el = document.querySelector(String(sel));
                        if (!el) {
                            return null;
                        }
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        const rect = el.getBoundingClientRect();
                        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                    }, selector);

                    if (!coords) {
                        return { ok: false, output: `Input not found: "${selector}"`, summary: `Input not found: ${selector}` };
                    }
                    await this.moveCursorAndClick(page, coords.x, coords.y);
                    await page.keyboard.type(text, { delay: 30 });
                    if (submit) {
                        await page.keyboard.press('Enter');
                    }
                    return {
                        ok: true,
                        output: `Typed "${text}" into ${selector}${submit ? ' and pressed Enter' : ''}.`,
                        summary: `Typed into ${selector}`,
                    };
                }

                case 'browser_scroll': {
                    const dir = String(args.direction || 'down').toLowerCase();
                    const delta = dir === 'up' ? -500 : 500;
                    await page.evaluate((d: unknown) => window.scrollBy({ top: Number(d), behavior: 'smooth' }), delta);
                    return {
                        ok: true,
                        output: `Scrolled ${dir}.`,
                        summary: `Scrolled ${dir}`,
                    };
                }

                default:
                    return undefined;
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, output: `Browser error: ${msg}`, summary: `Browser failed: ${msg.slice(0, 60)}` };
        }
    }
}
