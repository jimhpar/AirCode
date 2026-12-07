import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution, FrontendApplication, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { Command, CommandRegistry } from '@theia/core/lib/common/command';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog';
import { AirCodeBackendService } from '../common/aircode-protocol';
import { AirCodeWidget } from './aircode-widget';

export const AirCodeToggleCommand: Command = {
    id: 'aircode.togglePanel',
    label: 'AirCode: Toggle AI Panel',
};

export const AirCodeSelectModelsFolderCommand: Command = {
    id: 'aircode.selectLocalModelsFolder',
    label: 'AirCode: Select Local .gguf Models Folder',
};

@injectable()
export class AirCodeViewContribution
    extends AbstractViewContribution<AirCodeWidget>
    implements FrontendApplicationContribution
{
    @inject(FileDialogService)
    protected readonly fileDialogService!: FileDialogService;

    @inject(PreferenceService)
    protected readonly preferenceService!: PreferenceService;

    @inject(AirCodeBackendService)
    protected readonly backendService!: AirCodeBackendService;

    constructor() {
        super({
            widgetId: AirCodeWidget.ID,
            widgetName: AirCodeWidget.LABEL,
            defaultWidgetOptions: {
                area: 'right',
            },
            toggleCommandId: AirCodeToggleCommand.id,
        });
    }

    async onStart(_app: FrontendApplication): Promise<void> {
        await this.openView({ activate: true, reveal: true });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(AirCodeSelectModelsFolderCommand, {
            execute: async () => {
                const uri = await this.fileDialogService.showOpenDialog({
                    title: 'Select Local .gguf Models Folder',
                    openLabel: 'Select Folder',
                    canSelectFolders: true,
                    canSelectFiles: false,
                    canSelectMany: false,
                });
                if (!uri) {
                    return;
                }
                const folderPath = uri.path.fsPath();
                await this.preferenceService.set(
                    'configureModels.localModelsDir',
                    folderPath,
                    PreferenceScope.User
                );
                const current = await this.backendService.getSettings();
                await this.backendService.saveSettings({ ...current, localModelsDir: folderPath });
            },
        });
    }
}
