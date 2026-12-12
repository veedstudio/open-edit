import { setTimeout as delay } from 'node:timers/promises';
import { ExternalApiProvider, object, type ExternalOptions, type Fields, type Reply, type Request } from './external-api.ts';

export class ReplicateProvider extends ExternalApiProvider {
  constructor(settings: Fields = {}, options: ExternalOptions = {}) {
    super(settings, options, { name: 'replicate', apiKeyEnv: 'REPLICATE_API_TOKEN', baseUrl: 'https://api.replicate.com/v1', models: {} });
  }

  protected override async send(request: Request, model: string): Promise<Reply> {
    const { signal } = request.input;
    const input = await this.fields(request);
    const named = /^[\w.-]+\/[\w.-]+$/.test(model);
    const version = model.split(':').at(-1);
    const url = this.path(request.task, named ? 'models/' + model + '/predictions' : 'predictions');
    const response = await this.http(url, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', Prefer: 'wait=30' },
      body: JSON.stringify(named ? { input } : { input, version }),
    });
    let job = object(await response.json());
    const id = job.id;
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw new Error('Replicate returned no valid prediction id. Check history before retrying.');
    const deadline = Date.now() + 900_000;
    while (job.status !== 'succeeded') {
      if (!['starting', 'processing'].includes(String(job.status)) || Date.now() >= deadline) {
        throw new Error('Check Replicate prediction ' + id + ' before retrying. Status: ' + job.status);
      }
      if (this.options.sleep) await this.options.sleep(1500, signal);
      else await delay(1500, undefined, { signal });
      // Never follow a server-provided URL with the account token.
      const res = await this.http(this.base + '/predictions/' + id, { signal });
      job = object(await res.json());
    }
    return { data: job.output, requestId: id };
  }
}
