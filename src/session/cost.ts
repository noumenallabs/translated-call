// Scoped call cost & notice registry (LRU eviction instead of FIFO) plus per-session stream/request cost tracking.
import { randomUUID } from "node:crypto";
import { appendRequest, type RequestRecord } from "../accounting.ts";
import type { Lang } from "../languages.ts";
import type { Cost } from "../prices.ts";
import type { Direction } from "../vendors/types.ts";

const MAX_REMEMBERED_CALLS = 500;

export class CallRegistry {
  private readonly noticesByCall = new Map<string, Set<Lang>>();
  private readonly costByCall = new Map<string, Required<Cost>>();
  private readonly costListeners = new WeakMap<Required<Cost>, Set<() => void>>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_REMEMBERED_CALLS) {
    this.maxEntries = maxEntries;
  }

  /** LRU touch: moves an accessed entry to the end so active calls are never evicted ahead of idle ones. */
  private touch<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }

  public noticesFor(callId: string, parentCallId = ""): Set<Lang> {
    const existing = parentCallId ? this.noticesByCall.get(parentCallId) : undefined;
    if (existing && parentCallId) this.touch(this.noticesByCall, parentCallId, existing);
    const notices = existing ?? new Set<Lang>();
    this.touch(this.noticesByCall, callId, notices);
    return notices;
  }

  public costFor(callId: string, parentCallId = ""): Required<Cost> {
    const existing = parentCallId ? this.costByCall.get(parentCallId) : undefined;
    if (existing && parentCallId) this.touch(this.costByCall, parentCallId, existing);
    const cost = existing ?? { inr: 0, usd: 0 };
    this.touch(this.costByCall, callId, cost);
    return cost;
  }

  public subscribe(cost: Required<Cost>, listener: () => void): () => void {
    const listeners = this.costListeners.get(cost) ?? new Set<() => void>();
    this.costListeners.set(cost, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  public notify(cost: Required<Cost>): void {
    for (const listener of this.costListeners.get(cost) ?? []) listener();
  }
}

/** Default fallback registry for standalone CallSession instances created without a server-scoped registry. */
export const defaultCallRegistry = new CallRegistry();

type StreamTotal = Pick<RequestRecord, "stage" | "service" | "direction" | "callId"> &
  Required<Cost> & { id: string; flushed?: boolean; sequence: number };

export class CostTracker {
  private readonly registry: CallRegistry;
  private readonly metricsDir?: string;
  private readonly callLimits?: Cost;
  private cost: Required<Cost> = { inr: 0, usd: 0 };
  private costBefore: Required<Cost> = { inr: 0, usd: 0 };
  private unsubscribeCost?: () => void;
  private streamed = new Map<string, StreamTotal>();

  constructor(opts: { registry: CallRegistry; metricsDir?: string; callLimits?: Cost }) {
    this.registry = opts.registry;
    this.metricsDir = opts.metricsDir;
    this.callLimits = opts.callLimits;
  }

  public current(): Required<Cost> {
    return this.cost;
  }

  /** Rounded cost incurred by this session segment alone (delta since `begin()`). */
  public segmentTotals(): { costInr: number; costUsd: number } {
    return {
      costInr: Math.round((this.cost.inr - this.costBefore.inr) * 100) / 100,
      costUsd: Math.round((this.cost.usd - this.costBefore.usd) * 10_000) / 10_000,
    };
  }

  public limitReached(): boolean {
    return (
      this.cost.inr >= (this.callLimits?.inr ?? Infinity) ||
      this.cost.usd >= (this.callLimits?.usd ?? Infinity)
    );
  }

  public begin(callId: string, parentCallId?: string): void {
    this.unsubscribe();
    this.recordStreams();
    this.cost = this.registry.costFor(callId, parentCallId);
    this.costBefore = { ...this.cost };
  }

  public watch(onChange: (cost: Required<Cost>) => void): void {
    this.unsubscribe();
    const cost = this.cost;
    this.unsubscribeCost = this.registry.subscribe(cost, () => {
      if (this.cost === cost) onChange(cost);
    });
  }

  public unsubscribe(): void {
    this.unsubscribeCost?.();
    this.unsubscribeCost = undefined;
  }

  /** For services to report charges as they happen. Late usage still belongs to the call it was for. */
  public counter(): (cost: Cost) => void {
    const cost = this.cost;
    return ({ inr = 0, usd = 0 }) => {
      cost.inr += inr;
      cost.usd += usd;
      this.registry.notify(cost);
    };
  }

  public streamCounter(
    callId: string,
    stage: "speech" | "live",
    service: string,
    direction: Direction,
  ): (cost: Cost) => void {
    const count = this.counter();
    const key = `${stage} ${service} ${direction}`;
    const sum = this.streamed.get(key) ?? {
      stage,
      service,
      direction,
      inr: 0,
      usd: 0,
      id: randomUUID(),
      sequence: 0,
      callId,
    };
    this.streamed.set(key, sum);
    return (cost) => {
      if (sum.flushed) {
        appendRequest(this.metricsDir ?? "", {
          callId: sum.callId,
          stage,
          service,
          direction,
          outcome: "ok",
          id: `${sum.id}:${++sum.sequence}`,
          adjustment: true,
          ...cost,
        });
      } else {
        sum.inr += cost.inr ?? 0;
        sum.usd += cost.usd ?? 0;
      }
      count(cost);
    };
  }

  public requestLog(
    callId: string,
    direction: Direction,
    reverse = false,
  ): (request: Omit<RequestRecord, "callId" | "stage" | "direction">) => void {
    return (request) =>
      appendRequest(this.metricsDir ?? "", {
        callId,
        stage: "translate",
        direction,
        ...request,
        reverse,
        service: request.service + (reverse ? " subtitle" : ""),
      });
  }

  public recordStreams(): void {
    for (const sum of this.streamed.values()) {
      appendRequest(this.metricsDir ?? "", { ...sum, outcome: "ok" });
      sum.flushed = true;
    }
    this.streamed.clear();
  }
}
