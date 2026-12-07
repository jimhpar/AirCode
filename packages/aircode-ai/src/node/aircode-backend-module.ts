import { ContainerModule } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { AIRCODE_BACKEND_PATH, AirCodeBackendService, AirCodeClient } from '../common/aircode-protocol';
import { AirCodeBackendServiceImpl } from './aircode-backend-service';

export default new ContainerModule(bind => {
    bind(AirCodeBackendServiceImpl).toSelf().inSingletonScope();
    bind(AirCodeBackendService).toService(AirCodeBackendServiceImpl);

    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<AirCodeClient>(AIRCODE_BACKEND_PATH, client => {
            const service = ctx.container.get<AirCodeBackendServiceImpl>(AirCodeBackendServiceImpl);
            service.setClient(client);
            client.onDidCloseConnection(() => service.setClient(undefined));
            return service;
        })
    ).inSingletonScope();
});
