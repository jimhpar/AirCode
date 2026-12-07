import { injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { AgentStreamEvent, AirCodeClient } from '../common/aircode-protocol';

@injectable()
export class AirCodeClientImpl implements AirCodeClient {
    private readonly onEventEmitter = new Emitter<AgentStreamEvent>();
    readonly onEvent: Event<AgentStreamEvent> = this.onEventEmitter.event;

    onAgentEvent(event: AgentStreamEvent): void {
        this.onEventEmitter.fire(event);
    }
}
