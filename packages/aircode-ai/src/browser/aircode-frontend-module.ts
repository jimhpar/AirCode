import { ContainerModule } from '@theia/core/shared/inversify';
import {
    bindViewContribution,
    FrontendApplicationContribution,
    WebSocketConnectionProvider,
    WidgetFactory,
} from '@theia/core/lib/browser';
import { UndoRedoHandler } from '@theia/core/lib/browser/undo-redo-handler';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceLayoutProvider } from '@theia/preferences/lib/browser/util/preference-layout';
import {
    AIRCODE_BACKEND_PATH,
    AirCodeBackendService,
    AirCodeClient,
} from '../common/aircode-protocol';
import { AirCodeClientImpl } from './aircode-client';
import {
    AirCodeHistoryViewContribution,
    AirCodeUndoRedoHandler,
    AirCodeViewContribution,
} from './aircode-contribution';
import { AirCodeHistoryWidget } from './aircode-history-widget';
import { AirCodePreferenceLayoutProvider, AirCodePreferenceSchema } from './aircode-preferences';
import { AirCodeWidget } from './aircode-widget';
import './style/aircode.css';

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    bind(PreferenceContribution).toConstantValue({ schema: AirCodePreferenceSchema });
    bind(AirCodePreferenceLayoutProvider).toSelf().inSingletonScope();
    if (isBound(PreferenceLayoutProvider)) {
        rebind(PreferenceLayoutProvider).toService(AirCodePreferenceLayoutProvider);
    } else {
        bind(PreferenceLayoutProvider).toService(AirCodePreferenceLayoutProvider);
    }
    bind(AirCodeUndoRedoHandler).toSelf().inSingletonScope();
    bind(UndoRedoHandler).toService(AirCodeUndoRedoHandler);
    bind(AirCodeClientImpl).toSelf().inSingletonScope();
    bind(AirCodeClient).toService(AirCodeClientImpl);

    bindViewContribution(bind, AirCodeViewContribution);
    bind(FrontendApplicationContribution).toService(AirCodeViewContribution);

    bindViewContribution(bind, AirCodeHistoryViewContribution);
    bind(FrontendApplicationContribution).toService(AirCodeHistoryViewContribution);
    bind(AirCodeHistoryWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: AirCodeHistoryWidget.ID,
        createWidget: () => ctx.container.get<AirCodeHistoryWidget>(AirCodeHistoryWidget),
    })).inSingletonScope();

    bind(AirCodeWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: AirCodeWidget.ID,
        createWidget: () => ctx.container.get<AirCodeWidget>(AirCodeWidget),
    })).inSingletonScope();

    bind(AirCodeBackendService).toDynamicValue(ctx => {
        const connection = ctx.container.get(WebSocketConnectionProvider);
        const client = ctx.container.get(AirCodeClientImpl);
        return connection.createProxy<AirCodeBackendService>(AIRCODE_BACKEND_PATH, client);
    }).inSingletonScope();
});
