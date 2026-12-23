import { SIGNAL } from './constants';
import { ReactiveArray } from './reactive';


interface Computed<T> {
    cleanup: VoidFunction | VoidFunction[] | null;
    deps: Link | null;
    depsTail: Link | null;
    disposal: VoidFunction | null;
    equals: ((a: unknown, b: unknown) => boolean) | null;
    error: unknown;
    fn: (onCleanup: (fn: VoidFunction) => typeof fn) => T;
    gv: number;
    height: number;
    nextHeap: Computed<unknown> | undefined;
    nextOwned: Computed<unknown> | null;
    owned: Computed<unknown> | null;
    owner: Computed<unknown> | null;
    ownerSlot: number;
    pending: Signal<boolean> | null;
    prevHeap: Computed<unknown>;
    prevOwned: Computed<unknown> | null;
    rv: number;
    state: number;
    subs: Link | null;
    subsTail: Link | null;
    value: T;
}

type ComputedResult<T> =
    T extends Promise<unknown> | AsyncIterable<unknown>
        ? Computed<Settled<T>> & { pending: Signal<boolean> }
        : Computed<Settled<T>>;

interface Link {
    dep: Signal<unknown> | Computed<unknown>;
    nextDep: Link | null;
    nextSub: Link | null;
    prevSub: Link | null;
    sub: Computed<unknown>;
    version: number;
}

// If we expose internals optimizing compiler may break api.
// Instead we will use this as a shim.
declare const READONLY: unique symbol;

type Reactive<T> = T extends (...args: never[]) => infer R
    ? Settled<R> & { readonly [READONLY]: true }
    : T extends (infer U)[]
        // `$length` / `$set` are what the compiler lowers `.length` and element writes to
        ? U[] & Pick<ReactiveArray<U>, '$length' | '$set' | 'clear' | 'dispose' | 'on' | 'once' | 'reconcile'>
        : T extends Record<PropertyKey, unknown>
            ? { [K in keyof T]: T[K] extends (infer U)[] ? Reactive<U[]> : T[K]; } & { dispose: VoidFunction }
            : T;

type SelectorSignal<T> = Signal<boolean> & {
    key: T;
    parent: Signal<T>;
};

// A fn returning a Promise/AsyncIterable yields a settled value; a plain fn yields its value.
type Settled<T> =
    T extends Promise<infer U> ? Awaited<U> | undefined :
    T extends AsyncIterable<infer U> ? U | undefined :
    T;

type Signal<T> = {
    equals: ((a: unknown, b: unknown) => boolean) | null;
    key: unknown;
    keys: Map<T, SelectorSignal<T>> | null;
    nextPending: Signal<unknown> | null;
    parent: Signal<unknown> | undefined;
    rv: number;
    state: number;
    subs: Link | null;
    subsTail: Link | null;
    type: typeof SIGNAL;
    value: T;
};


export type {
    Computed,
    ComputedResult,
    Link,
    Reactive,
    SelectorSignal,
    Settled,
    Signal
};
