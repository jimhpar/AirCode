import { ContainerModule } from '@theia/core/shared/inversify';
import {
    bindViewContribution,
    FrontendApplicationContribution,
    WebSocketConnectionProvider,
    WidgetFactory,
} from '@theia/core/lib/browser';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import {
    AIRCODE_BACKEND_PATH,
    AirCodeBackendService,
    AirCodeClient,
} from '../common/aircode-protocol';
import { AirCodeClientImpl } from './aircode-client';
import { AirCodeViewContribution } from './aircode-contribution';
import { AirCodePreferenceSchema } from './aircode-preferences';
import { AirCodeWidget } from './aircode-widget';
import './style/aircode.css';

export default new ContainerModule(bind => {
    bind(PreferenceContribution).toConstantValue({ schema: AirCodePreferenceSchema });
    bind(AirCodeClientImpl).toSelf().inSingletonScope();
    bind(AirCodeClient).toService(AirCodeClientImpl);

    bindViewContribution(bind, AirCodeViewContribution);
    bind(FrontendApplicationContribution).toService(AirCodeViewContribution);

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
