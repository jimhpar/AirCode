/**
 * This file can be edited to adjust the ESBuild build process.
 * To reset, delete this file and rerun theia build again.
 */
import { browserOptions, watch } from './gen-esbuild.browser.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';
import { electronOptions } from './gen-esbuild.electron.mjs';
import esbuild from 'esbuild';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
let hasWinCaCerts = true;
try {
    require.resolve('@vscode/windows-ca-certs');
} catch {
    hasWinCaCerts = false;
}

const electronCjsBridgePlugin = {
    name: 'electron-cjs-bridge',
    setup(build) {
        build.onResolve({ filter: /^electron$/ }, args => {
            if (args.namespace === 'electron-cjs-bridge') {
                return { path: 'electron', external: true };
            }
            return {
                path: 'electron',
                namespace: 'electron-cjs-bridge',
            };
        });
        build.onLoad({ filter: /.*/, namespace: 'electron-cjs-bridge' }, () => ({
            contents: [
                "import electron from 'electron';",
                'export default electron;',
                'export const {',
                '  app, BrowserWindow, ipcMain, dialog, shell, nativeImage,',
                '  Menu, Tray, screen, session, clipboard, globalShortcut,',
                '  nativeTheme, webContents, contextBridge, ipcRenderer',
                '} = electron;',
            ].join('\n'),
            loader: 'js',
        }));
    },
};

nodeOptions.plugins = [electronCjsBridgePlugin, ...(nodeOptions.plugins || [])];
nodeOptions.external = [...(nodeOptions.external || []), 'node-llama-cpp', 'puppeteer-core', '@modelcontextprotocol/sdk'];
electronOptions.plugins = [electronCjsBridgePlugin, ...(electronOptions.plugins || [])];

if (!hasWinCaCerts) {
    const optionalWinCaPlugin = {
        name: 'optional-windows-ca-certs',
        setup(build) {
            build.onResolve({ filter: /^@vscode\/windows-ca-certs$/ }, () => ({
                path: '@vscode/windows-ca-certs',
                external: true,
            }));
        },
    };
    nodeOptions.plugins = [optionalWinCaPlugin, ...(nodeOptions.plugins || [])];
    electronOptions.plugins = [optionalWinCaPlugin, ...(electronOptions.plugins || [])];
}

const browserContext = await esbuild.context(browserOptions);
const nodeContext = await esbuild.context(nodeOptions);
const electronContext = await esbuild.context(electronOptions);

if (watch) {
    await Promise.all([
        browserContext.watch(),
        nodeContext.watch(),
        electronContext.watch(),
    ]);
} else {
    try {
        await browserContext.rebuild();
        await browserContext.dispose();
        await nodeContext.rebuild();
        await nodeContext.dispose();
        await electronContext.rebuild();
        await electronContext.dispose();
    } catch {
        process.exit(1);
    }
}
