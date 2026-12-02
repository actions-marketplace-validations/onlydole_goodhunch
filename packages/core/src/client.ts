import {
  TypeSafeClient,
  type Questions,
  type RequestOptions,
  type SystemOneRequest,
  type SystemOneResult,
  type TypeSafeClientConfig,
} from "@typesafe-ai/sdk";

export const JEV_INPUT_USD_PER_MILLION = 0.042;

export interface JevCallMetadata {
  readonly model: string;
  readonly latencyMs: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly requestId: string | undefined;
}

export interface JevRunSuccess<Q extends Questions> {
  readonly ok: true;
  readonly result: SystemOneResult<Q>;
  readonly meta: JevCallMetadata;
}

export interface JevRunFailure {
  readonly ok: false;
  readonly error: string;
  readonly status: number | undefined;
  readonly latencyMs: number;
}

export type JevRunOutcome<Q extends Questions> = JevRunSuccess<Q> | JevRunFailure;

export interface JevRunnerOptions {
  readonly enableImages?: boolean;
  readonly enableLongContext?: boolean;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface JevRunner {
  evaluate<Q extends Questions>(
    request: SystemOneRequest<Q>,
    options?: JevRunnerOptions,
  ): Promise<JevRunOutcome<Q>>;
}

/**
 * Calls `runner.evaluate` and turns a rejected promise, a synchronous throw, or a missing outcome
 * into a failed outcome. Each caller then applies its own failure policy, so an injected runner
 * that rejects can't skip routing.
 */
export async function evaluateSafely<Q extends Questions>(
  runner: JevRunner,
  request: SystemOneRequest<Q>,
  options?: JevRunnerOptions,
): Promise<JevRunOutcome<Q>> {
  const start = performance.now();
  const failure = (error: string): JevRunFailure => ({
    ok: false,
    error,
    status: undefined,
    latencyMs: Math.round(performance.now() - start),
  });
  try {
    const outcome: unknown = await runner.evaluate(request, options);
    if (typeof outcome !== "object" || outcome === null || typeof (outcome as { ok?: unknown }).ok !== "boolean") {
      return failure("Jev runner returned no outcome");
    }
    return outcome as JevRunOutcome<Q>;
  } catch (err) {
    return failure(`Jev runner threw (${err instanceof Error ? err.message : String(err)})`);
  }
}

export function estimateJevCostUsd(inputTokens: number | null): number | null {
  if (inputTokens === null || !Number.isFinite(inputTokens) || inputTokens < 0) {
    return null;
  }
  return (inputTokens / 1_000_000) * JEV_INPUT_USD_PER_MILLION;
}

export function buildDangerZoneHeaders(options?: JevRunnerOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options?.enableImages) {
    headers["TypeSafe-Danger-Zone-Images"] = "true";
  }
  if (options?.enableLongContext) {
    headers["TypeSafe-Danger-Zone-Long-Context"] = "true";
  }
  if (options?.headers) {
    Object.assign(headers, options.headers);
  }
  return headers;
}

/**
 * SDK 0.7.0 takes and releases a reader on the response body before parsing it. Bun marks the
 * body used once a reader is taken, so every parse fails with "Body already used". Reading the
 * body here and handing the SDK a copy with no stream keeps the SDK's own parse working on Bun
 * and Node alike. The read still runs under the SDK's abort signal, so its timeout applies.
 */
function bufferedResponse(res: Response, bytes: ArrayBuffer): Response {
  const make = (): Response => {
    const copy = new Response(bytes.byteLength > 0 ? bytes.slice(0) : null, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return new Proxy(copy, {
      get(target, prop) {
        if (prop === "body") return null;
        if (prop === "clone") return make;
        if (prop === "url") return res.url;
        if (prop === "redirected") return res.redirected;
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return make();
}

export const bufferedFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const res = await globalThis.fetch(input, init);
  return bufferedResponse(res, await res.arrayBuffer());
};

export function createLiveJevRunner(config?: TypeSafeClientConfig): JevRunner {
  const resolved: TypeSafeClientConfig = { defaultModel: "jev-1.14.0", ...config };
  if (resolved.fetch === undefined) resolved.fetch = bufferedFetch;
  const client = new TypeSafeClient(resolved);

  return {
    async evaluate<Q extends Questions>(
      request: SystemOneRequest<Q>,
      options?: JevRunnerOptions,
    ): Promise<JevRunOutcome<Q>> {
      const start = performance.now();
      const headers = buildDangerZoneHeaders(options);
      const reqOptions: RequestOptions = {
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      };

      try {
        const { data, requestId } = await client.systemOne(request, reqOptions).withResponse();
        const latencyMs = Math.round(performance.now() - start);
        return {
          ok: true,
          result: data,
          meta: {
            model: data.model,
            latencyMs,
            inputTokens: data.usage.input_tokens,
            outputTokens: data.usage.output_tokens,
            estimatedCostUsd: estimateJevCostUsd(data.usage.input_tokens),
            requestId,
          },
        };
      } catch (err) {
        const latencyMs = Math.round(performance.now() - start);
        const status =
          typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
            ? err.status
            : undefined;
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: message,
          status,
          latencyMs,
        };
      }
    },
  };
}

export type StubEvaluator = (
  request: SystemOneRequest<Questions>,
  options?: JevRunnerOptions,
) => Promise<SystemOneResult<Questions>> | SystemOneResult<Questions>;

export function createStubJevRunner(handler: StubEvaluator): JevRunner {
  return {
    async evaluate<Q extends Questions>(
      request: SystemOneRequest<Q>,
      options?: JevRunnerOptions,
    ): Promise<JevRunOutcome<Q>> {
      const start = performance.now();
      try {
        const result = (await handler(
          request as SystemOneRequest<Questions>,
          options,
        )) as SystemOneResult<Q>;
        const latencyMs = Math.round(performance.now() - start);
        return {
          ok: true,
          result,
          meta: {
            model: result.model,
            latencyMs,
            inputTokens: result.usage.input_tokens,
            outputTokens: result.usage.output_tokens,
            estimatedCostUsd: estimateJevCostUsd(result.usage.input_tokens),
            requestId: "stub-request",
          },
        };
      } catch (err) {
        const latencyMs = Math.round(performance.now() - start);
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          status: undefined,
          latencyMs,
        };
      }
    },
  };
}
