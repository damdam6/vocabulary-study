/**
 * vitest(Node)용 `cloudflare:workers` 대역. 실제 런타임에서는 workerd가 이 모듈을 제공한다.
 * 진입점 클래스는 생성자에서 받은 ctx·env를 보관하는 것만 흉내 낸다 — RPC 직렬화는 다루지 않는다.
 */

export class WorkerEntrypoint<E = unknown> {
  protected ctx: ExecutionContext;
  protected env: E;
  constructor(ctx: ExecutionContext, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class DurableObject<E = unknown> {
  protected ctx: DurableObjectState;
  protected env: E;
  constructor(ctx: DurableObjectState, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}
