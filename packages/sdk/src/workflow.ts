import { status } from "./choices.js";
import type { Operation } from "./space.js";
import type { TomoTaskStatus } from "./types.js";

type Step<Input, Output> = (input: Input) => Output;
type Start<Args extends unknown[], Output> = (...args: Args) => Output;

/** Compose steps lazily, passing each resolved value to the next step. Nest sequences for longer chains. */
export function sequence<Args extends unknown[], A>(
  first: Start<Args, A>,
): Start<Args, Promise<Awaited<A>>>;
export function sequence<Args extends unknown[], A, B>(
  first: Start<Args, A>,
  second: Step<Awaited<A>, B>,
): Start<Args, Promise<Awaited<B>>>;
export function sequence<Args extends unknown[], A, B, C>(
  first: Start<Args, A>,
  second: Step<Awaited<A>, B>,
  third: Step<Awaited<B>, C>,
): Start<Args, Promise<Awaited<C>>>;
export function sequence<Args extends unknown[], A, B, C, D>(
  first: Start<Args, A>,
  second: Step<Awaited<A>, B>,
  third: Step<Awaited<B>, C>,
  fourth: Step<Awaited<C>, D>,
): Start<Args, Promise<Awaited<D>>>;
export function sequence<Args extends unknown[]>(
  first: Start<Args, unknown>,
  ...rest: Step<never, unknown>[]
): Start<Args, Promise<unknown>> {
  return async (...args) => {
    let value = await first(...args);
    for (const step of rest as Step<unknown, unknown>[]) value = await step(value);
    return value;
  };
}

/** Run steps concurrently with the same input and return their results in order. */
export function parallel<Args extends unknown[], Outputs extends unknown[]>(
  ...steps: { [Index in keyof Outputs]: Start<Args, Outputs[Index]> }
): Start<Args, Promise<{ [Index in keyof Outputs]: Awaited<Outputs[Index]> }>> {
  return (...args) =>
    Promise.all(steps.map(async (step) => step(...args))) as Promise<{
      [Index in keyof Outputs]: Awaited<Outputs[Index]>;
    }>;
}

/** Evaluate a condition at execution time and run the selected step. */
export function branch<Input, Yes, No>(
  condition: Step<Input, boolean | PromiseLike<boolean>>,
  whenTrue: Step<NoInfer<Input>, Yes>,
  whenFalse: Step<NoInfer<Input>, No>,
): Step<Input, Promise<Awaited<Yes> | Awaited<No>>> {
  return async (input): Promise<Awaited<Yes> | Awaited<No>> => {
    if (await condition(input)) return await whenTrue(input);
    return await whenFalse(input);
  };
}

export interface GoalOptions {
  readonly objective: string;
  readonly externalId?: string | undefined;
}

export interface GoalProgress {
  readonly total: number;
  readonly counts: Readonly<Record<TomoTaskStatus, number>>;
  readonly operations: readonly Operation[];
}

export interface Goal extends GoalOptions {
  track(operation: Operation): void;
  readonly progress: GoalProgress;
}

/** Track operation updates from a single Space in memory. */
export function goal(options: GoalOptions): Goal {
  const tracked = new Map<number, Operation>();
  let spaceId: string | undefined;
  return {
    ...options,
    track(operation) {
      if (spaceId !== undefined && operation.spaceId !== spaceId) {
        throw new TypeError("Track operations from one Space per goal.");
      }
      spaceId = operation.spaceId;
      tracked.set(operation.id, operation);
    },
    get progress() {
      const counts: Record<TomoTaskStatus, number> = {
        [status.dispatching]: 0,
        [status.running]: 0,
        [status.completed]: 0,
        [status.failed]: 0,
        [status.uncertain]: 0,
        [status.needsAttention]: 0,
      };
      const operations = [...tracked.values()];
      for (const operation of operations) counts[operation.status] += 1;
      return { total: operations.length, counts, operations };
    },
  };
}
