import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Message } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { AirCodeBackendService, ChatSessionSummary } from '../common/aircode-protocol';

@injectable()
export class AirCodeHistoryWidget extends ReactWidget {
    static readonly ID = 'aircode:history-panel';
    static readonly LABEL = 'Chat History';

    @inject(AirCodeBackendService)
    protected readonly backendService!: AirCodeBackendService;

    @inject(CommandService)
    protected readonly commandService!: CommandService;

    private sessions: ChatSessionSummary[] = [];

    @postConstruct()
    protected init(): void {
        this.id = AirCodeHistoryWidget.ID;
        this.title.label = AirCodeHistoryWidget.LABEL;
        this.title.caption = 'AirCode Chat History';
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-history';
        this.scrollOptions = undefined;
        this.addClass('aircode-widget-container');
        this.update();
        void this.refresh();
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        void this.refresh();
    }

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        void this.refresh();
    }

    async refresh(): Promise<void> {
        try {
            this.sessions = await this.backendService.listSessions();
        } catch {
            this.sessions = [];
        }
        this.update();
    }

    protected render(): React.ReactNode {
        return (
            <div className="aircode-panel">
                <div className="aircode-header">
                    <strong style={{ fontSize: '12px' }}>Chat History</strong>
                    <div className="aircode-header-actions">
                        <button
                            type="button"
                            className="aircode-icon-btn"
                            title="Refresh History"
                            onClick={() => void this.refresh()}
                        >
                            ↻
                        </button>
                        <button
                            type="button"
                            className="aircode-primary-btn"
                            style={{ padding: '4px 8px', fontSize: '11px' }}
                            onClick={() => void this.commandService.executeCommand('aircode.newChat')}
                        >
                            + New Chat
                        </button>
                    </div>
                </div>
                <div className="aircode-messages">
                    {this.sessions.length === 0 ? (
                        <div style={{ fontSize: '12px', opacity: 0.7 }}>
                            No saved chat sessions yet. Start chatting in AirCode AI and your sessions will appear here.
                        </div>
                    ) : (
                        this.sessions.map(s => (
                            <div
                                key={s.id}
                                className="aircode-skill-item"
                                style={{ cursor: 'pointer', alignItems: 'center' }}
                                onClick={() => void this.commandService.executeCommand('aircode.openSession', s.id)}
                            >
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <div
                                        style={{
                                            fontWeight: 600,
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                            whiteSpace: 'nowrap',
                                        }}
                                        title={s.title}
                                    >
                                        {s.title}
                                    </div>
                                    <div style={{ fontSize: '10.5px', opacity: 0.65 }}>
                                        {new Date(s.updatedAt).toLocaleString()} • {s.messageCount} msgs
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    className="aircode-att-remove"
                                    title="Delete Session"
                                    onClick={async e => {
                                        e.stopPropagation();
                                        await this.backendService.deleteSession(s.id);
                                        await this.refresh();
                                    }}
                                >
                                    ×
                                </button>
                            </div>
                        ))
                    )}
                </div>
            </div>
        );
    }
}
