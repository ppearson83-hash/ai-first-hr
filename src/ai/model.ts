/**
 * The model adapter. Callers depend on this interface only, so a stronger model can be added by configuration.
 * The first implementation is Cloudflare Workers AI (free tier); paid model spend is zero by default (D-006).
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelAdapter {
  readonly name: string;
  readonly paid: boolean;
  chat(messages: ChatMessage[], opts?: { maxTokens?: number }): Promise<string>;
  embed?(texts: string[]): Promise<number[][]>;
}

/** Minimal shape of the Workers AI binding, so this file needs no Cloudflare types. */
export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export function workersAi(ai: WorkersAiBinding, model = '@cf/meta/llama-3.1-8b-instruct'): ModelAdapter {
  return {
    name: `workers-ai:${model}`,
    paid: false,
    async chat(messages, opts) {
      const out = (await ai.run(model, { messages, max_tokens: opts?.maxTokens ?? 512 })) as { response?: string };
      return out.response ?? '';
    },
    async embed(texts) {
      const out = (await ai.run('@cf/baai/bge-small-en-v1.5', { text: texts })) as { data: number[][] };
      return out.data;
    },
  };
}

/** Refuses paid models unless the tenant's budget allows them. The MVP budget is zero. */
export function guardBudget(model: ModelAdapter, paidBudget: number): ModelAdapter {
  if (model.paid && paidBudget <= 0) throw new Error(`model ${model.name} is paid and the budget is zero`);
  return model;
}
