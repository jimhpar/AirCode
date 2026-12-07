import { ContainerModule, injectable } from '@theia/core/shared/inversify';
import {
    ElectronMainApplication,
    ElectronMainApplicationContribution,
} from '@theia/core/lib/electron-main/electron-main-application';
import * as fs from 'fs';
import * as path from 'path';

@injectable()
export class AirCodeElectronMainContribution implements ElectronMainApplicationContribution {
    onStart(application: ElectronMainApplication): void {
        const iconPath = this.resolveIconPath();
        if (!iconPath) {
            return;
        }
        try {
            const { app, BrowserWindow, nativeImage } = require('electron');
            app.setName('AirCode');
            const icon = nativeImage.createFromPath(iconPath);
            if (!icon.isEmpty()) {
                for (const win of BrowserWindow.getAllWindows()) {
                    win.setIcon(icon);
                }
                app.on('browser-window-created', (_event: unknown, win: { setIcon: (img: unknown) => void }) => {
                    win.setIcon(icon);
                });
            }
        } catch (err) {
            console.error('[AirCode] Failed to apply window icon:', err);
        }
    }

    private resolveIconPath(): string | undefined {
        const appRoot = process.env.THEIA_APP_PROJECT_PATH || '';
        const candidates = [
            appRoot ? path.resolve(appRoot, '../../icons/app_icon.png') : '',
            path.resolve(__dirname, '../../../../icons/app_icon.png'),
            path.resolve(process.cwd(), 'icons/app_icon.png'),
            path.resolve(process.cwd(), '../../icons/app_icon.png'),
        ].filter(Boolean);
        return candidates.find(p => fs.existsSync(p));
    }
}

export default new ContainerModule(bind => {
    bind(AirCodeElectronMainContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(AirCodeElectronMainContribution);
});
