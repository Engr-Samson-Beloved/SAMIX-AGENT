import {
  IPC_PROTOCOL_VERSION,
  type IpcError,
  type IpcMethod,
  type IpcRequest,
  type ResultOf,
} from '@samix/shared';
import type { Runtime } from '../runtime.js';
import { providerHasCredentials } from '../ai/index.js';

/**
 * Maps validated IPC requests onto runtime operations.
 *
 * Kept separate from the transports so that stdio (production) and loopback
 * HTTP (development) share one implementation and cannot drift — a bug fixed in
 * one would otherwise survive in the other.
 *
 * Every handler is total: it returns a result or a structured `IpcError`, and
 * never throws past this boundary. A transport that can be killed by a
 * malformed request is a denial-of-service on the user's own agent.
 */

export type RouterResult<M extends IpcMethod> =
  { ok: true; result: ResultOf<M> } | { ok: false; error: IpcError };

export interface PhoneGatewayRpc {
  status(): Promise<ResultOf<'phone.gateway.status'>>;
  start(): Promise<ResultOf<'phone.gateway.start'>>;
  stop(): Promise<ResultOf<'phone.gateway.stop'>>;
  beginPairing(): Promise<ResultOf<'phone.pair.begin'>>;
  listDevices(): Promise<ResultOf<'phone.devices.list'>>;
  revokeDevice(deviceId: string): Promise<boolean>;
}

export class RpcRouter {
  private phoneGateway: PhoneGatewayRpc | undefined;

  constructor(private readonly runtime: Runtime) {}

  attachPhoneGateway(gateway: PhoneGatewayRpc): void {
    if (this.phoneGateway) throw new Error('A phone gateway is already attached.');
    this.phoneGateway = gateway;
  }

  async handle(request: IpcRequest): Promise<RouterResult<IpcMethod>> {
    try {
      const result = await this.dispatch(request);
      return { ok: true, result: result as ResultOf<IpcMethod> };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.runtime.log.warn('rpc handler failed', { method: request.method, error: message });
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  }

  private async dispatch(request: IpcRequest): Promise<unknown> {
    const { agent, config, registry, logger, tasks } = this.runtime;

    switch (request.method) {
      case 'handshake': {
        if (request.params.protocolVersion !== IPC_PROTOCOL_VERSION) {
          // Version mismatch is fatal by design: silently proceeding with a
          // host that speaks a different protocol produces confusing partial
          // failures rather than one clear error.
          throw new Error(
            `Protocol mismatch: host speaks v${request.params.protocolVersion}, core speaks v${IPC_PROTOCOL_VERSION}.`,
          );
        }
        return {
          protocolVersion: IPC_PROTOCOL_VERSION,
          version: agent.status().version,
          pid: process.pid,
        };
      }

      case 'runtime.activate': {
        await this.runtime.activate();
        return { activated: true };
      }

      case 'status.get':
        return agent.status();

      case 'config.get':
        return config.get();

      case 'config.update': {
        const next = config.update(request.params);
        if (!next.voice.enabled || next.voice.microphoneDisabled) {
          await this.runtime.voice.cancel();
        }
        await this.refreshLlmStatus();
        return next;
      }

      case 'config.reset': {
        await this.runtime.voice.cancel();
        const next = config.reset();
        await this.refreshLlmStatus();
        return next;
      }

      case 'llm.test':
        return this.runtime.testLlm();

      case 'secrets.google.status': {
        const configured = (await this.runtime.secrets.list()).includes('google.apiKey');
        return { configured, persistent: this.runtime.credentialsPersistent };
      }

      case 'secrets.google.set': {
        await this.runtime.secrets.set('google.apiKey', request.params.value);
        await this.refreshLlmStatus();
        agent.setSubsystem({
          name: 'secrets',
          status: this.runtime.credentialsPersistent ? 'ready' : 'unavailable',
          detail: this.runtime.credentialsPersistent
            ? 'OS credential store'
            : 'in-memory for this session',
        });
        return { configured: true, persistent: this.runtime.credentialsPersistent };
      }

      case 'secrets.google.delete': {
        await this.runtime.secrets.delete('google.apiKey');
        await this.refreshLlmStatus();
        return { configured: false, persistent: this.runtime.credentialsPersistent };
      }

      case 'secrets.freemodel.status': {
        const configured = (await this.runtime.secrets.list()).includes('freemodel.apiKey');
        return { configured, persistent: this.runtime.credentialsPersistent };
      }

      case 'secrets.freemodel.set': {
        await this.runtime.secrets.set('freemodel.apiKey', request.params.value);
        await this.refreshLlmStatus();
        agent.setSubsystem({
          name: 'secrets',
          status: this.runtime.credentialsPersistent ? 'ready' : 'unavailable',
          detail: this.runtime.credentialsPersistent
            ? 'OS credential store'
            : 'in-memory for this session',
        });
        return { configured: true, persistent: this.runtime.credentialsPersistent };
      }

      case 'secrets.freemodel.session.set': {
        await this.runtime.secrets.set('freemodel.apiKey', request.params.value);
        await this.refreshLlmStatus();
        agent.setSubsystem({
          name: 'secrets',
          status: 'unavailable',
          detail: 'in-memory for this session; cleared when SAMIX exits',
        });
        return { configured: true, persistent: false };
      }

      case 'secrets.freemodel.session.delete': {
        await this.runtime.secrets.delete('freemodel.apiKey');
        await this.refreshLlmStatus();
        agent.setSubsystem({
          name: 'secrets',
          status: this.runtime.credentialsPersistent ? 'ready' : 'unavailable',
          detail: this.runtime.credentialsPersistent
            ? 'system credential store'
            : 'in-memory for this session',
        });
        return { configured: false, persistent: false };
      }

      case 'secrets.freemodel.delete': {
        await this.runtime.secrets.delete('freemodel.apiKey');
        await this.refreshLlmStatus();
        return { configured: false, persistent: this.runtime.credentialsPersistent };
      }

      case 'tools.list':
        return registry.describe(config.get().automation.mode);

      case 'task.submit':
        return agent.submit(request.params.instruction, request.params.source);

      case 'task.resume':
        return agent.resumeInterruptedTask(request.params.taskId);

      case 'task.cancel':
        return agent.cancel(request.params.reason);

      case 'task.get':
        return tasks.find(request.params.taskId) ?? null;

      case 'task.history':
        return tasks.recent(request.params.limit);

      case 'task.history.clear':
        return { cleared: tasks.clearHistory() };

      case 'privacy.activity.clear':
        return this.runtime.clearLocalActivity();

      case 'voice.start':
        return this.runtime.voice.start();

      case 'voice.stop':
        return this.runtime.voice.stop();

      case 'voice.cancel':
        return this.runtime.voice.cancel();

      case 'confirmation.respond':
        return agent.respondToConfirmation(request.params);

      case 'logs.tail':
        return logger.tail(request.params.limit, request.params.minLevel);

      case 'agent.mode.set':
        return agent.setMode(request.params.mode);

      case 'agent.emergencyStop':
        return agent.emergencyStop();
      case 'agent.resume':
        agent.resume();
        return agent.status();

      case 'phone.gateway.status':
        return this.requirePhoneGateway().status();

      case 'phone.gateway.start':
        return this.requirePhoneGateway().start();

      case 'phone.gateway.stop':
        return this.requirePhoneGateway().stop();

      case 'phone.pair.begin':
        return this.requirePhoneGateway().beginPairing();

      case 'phone.devices.list':
        return this.requirePhoneGateway().listDevices();

      case 'phone.device.revoke':
        return { revoked: await this.requirePhoneGateway().revokeDevice(request.params.deviceId) };

      case 'agent.shutdown': {
        // Acknowledge first, tear down after the reply is on the wire —
        // otherwise the caller sees a closed pipe instead of confirmation.
        setTimeout(() => this.runtime.shutdown(), 50).unref?.();
        setTimeout(() => void this.phoneGateway?.stop(), 50).unref?.();
        return { acknowledged: true };
      }

      default: {
        // Exhaustiveness: adding an IPC method without a handler fails the build.
        const unreachable: never = request;
        throw new Error(`Unhandled IPC method: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  private requirePhoneGateway(): PhoneGatewayRpc {
    if (!this.phoneGateway) throw new Error('The phone gateway is not available in this host.');
    return this.phoneGateway;
  }

  private async refreshLlmStatus(): Promise<void> {
    const llm = this.runtime.config.get().llm;
    let configured = false;
    try {
      configured = await providerHasCredentials(llm.provider, (key) =>
        this.runtime.secrets.get(key),
      );
    } catch (cause) {
      this.runtime.agent.setSubsystem({
        name: 'llm',
        status: 'error',
        detail: `Could not read the selected provider credential: ${String(cause)}`,
      });
      return;
    }
    this.runtime.agent.setSubsystem({
      name: 'llm',
      status: configured ? 'ready' : 'unavailable',
      detail: configured
        ? `${llm.provider}: ${llm.plannerModel} / ${llm.fastModel}`
        : 'no API key configured — planning falls back to deterministic rules',
    });
  }
}
