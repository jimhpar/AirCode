import { inject, injectable } from '@theia/core/shared/inversify';
import {
    AbstractViewContribution,
    CommonCommands,
    FrontendApplication,
    FrontendApplicationContribution,
    KeybindingRegistry,
} from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { UndoRedoHandler } from '@theia/core/lib/browser/undo-redo-handler';
import { Command, CommandRegistry } from '@theia/core/lib/common/command';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog';
import { AirCodeBackendService } from '../common/aircode-protocol';
import { AirCodeHistoryWidget } from './aircode-history-widget';
import { AirCodeWidget } from './aircode-widget';

export const AirCodeToggleCommand: Command = {
    id: 'aircode.togglePanel',
    label: 'AirCode: Toggle AI Panel',
};

export const AirCodeNewChatCommand: Command = {
    id: 'aircode.newChat',
    label: 'AirCode: New Chat Session',
};

export const AirCodeOpenSessionCommand: Command = {
    id: 'aircode.openSession',
    label: 'AirCode: Open Chat Session',
};

export const AirCodeSelectModelsFolderCommand: Command = {
    id: 'aircode.selectLocalModelsFolder',
    label: 'AirCode: Select Local .gguf Models Folder',
};

@injectable()
export class AirCodeHistoryViewContribution
    extends AbstractViewContribution<AirCodeHistoryWidget>
    implements FrontendApplicationContribution
{
    constructor() {
        super({
            widgetId: AirCodeHistoryWidget.ID,
            widgetName: AirCodeHistoryWidget.LABEL,
            defaultWidgetOptions: {
                area: 'right',
            },
        });
    }

    async initializeLayout(): Promise<void> {
        await this.openView({ activate: false, reveal: false });
    }

    async onStart(): Promise<void> {
        await this.openView({ activate: false, reveal: false });
    }
}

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

    @inject(ClipboardService)
    protected readonly clipboardService!: ClipboardService;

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

    tryGetChatWidget(): AirCodeWidget | undefined {
        return this.tryGetWidget();
    }

    async onStart(_app: FrontendApplication): Promise<void> {
        void this.applyTopLeftIcon();
        await this.openView({ activate: true, reveal: true });
    }

    private async applyTopLeftIcon(): Promise<void> {
        try {
            const iconUri = await this.backendService.getAppIconDataUri();
            if (!iconUri) {
                return;
            }
            const style = document.createElement('style');
            style.textContent = `
                #theia-top-panel .theia-icon {
                    background-image: url("${iconUri}") !important;
                    background-size: contain !important;
                    background-repeat: no-repeat !important;
                    background-position: center !important;
                    width: 18px !important;
                    height: 18px !important;
                    margin: 6px 8px 4px 10px !important;
                    border-radius: 4px !important;
                    align-self: center !important;
                }
            `;
            document.head.appendChild(style);
        } catch {
            // ignore
        }
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);

        commands.registerCommand(AirCodeNewChatCommand, {
            execute: async () => {
                const w = await this.openView({ activate: true, reveal: true });
                await w.startNewSession();
            },
        });

        commands.registerCommand(AirCodeOpenSessionCommand, {
            execute: async (sessionId: string) => {
                if (!sessionId) {
                    return;
                }
                const w = await this.openView({ activate: true, reveal: true });
                await w.openSession(sessionId);
            },
        });

        commands.registerHandler(CommonCommands.PASTE.id, {
            isEnabled: () => {
                const w = this.tryGetWidget();
                return Boolean(w && w.isChatInputFocused());
            },
            execute: async () => {
                const w = this.tryGetWidget();
                if (w) {
                    await w.pasteFromClipboard(() => Promise.resolve(this.clipboardService.readText()));
                }
            },
        });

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

    override registerKeybindings(keybindings: KeybindingRegistry): void {
        super.registerKeybindings(keybindings);
        keybindings.registerKeybinding({
            command: AirCodeToggleCommand.id,
            keybinding: 'ctrlcmd+l',
        });
        keybindings.registerKeybinding({
            command: CommonCommands.REDO.id,
            keybinding: 'ctrlcmd+shift+z',
        });
    }
}

@injectable()
export class AirCodeUndoRedoHandler implements UndoRedoHandler<AirCodeWidget> {
    readonly priority = 2000;

    constructor(
        @inject(AirCodeViewContribution) protected readonly viewContribution: AirCodeViewContribution
    ) {}

    select(): AirCodeWidget | undefined {
        const w = this.viewContribution.tryGetChatWidget();
        if (w && w.isChatInputFocused()) {
            return w;
        }
        return undefined;
    }

    undo(widget: AirCodeWidget): void {
        widget.undoInput();
    }

    redo(widget: AirCodeWidget): void {
        widget.redoInput();
    }
}
