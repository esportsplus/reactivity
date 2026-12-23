# @esportsplus/reactivity

A fine-grained reactivity system with compile-time transformations. Write reactive code with natural JavaScript syntax while the compiler generates optimized signal-based code.

## Installation

```bash
pnpm add @esportsplus/reactivity
```

## Core Concepts

The library provides a `reactive()` function that acts as a compile-time macro. At build time, transformer plugins convert `reactive()` calls into optimized signal/computed primitives.

### Reactive Primitives

```typescript
import { reactive, effect } from '@esportsplus/reactivity';

// Signals - reactive values
let count = reactive(0);
let name = reactive('John');

// Read values naturally
console.log(count);  // 0
console.log(name);   // 'John'

// Write with simple assignment
count = 10;
name = 'Jane';

// Compound assignments work
count += 5;
count++;

// Computed values - derived from other reactive values
let doubled = reactive(() => count * 2);
console.log(doubled);  // 30
```

### Reactive Objects

```typescript
import { reactive } from '@esportsplus/reactivity';

let user = reactive({
    age: 25,
    name: 'John',
    // Computed properties are arrow functions
    canVote: () => user.age >= 18
});

console.log(user.name);     // 'John'
console.log(user.canVote);  // true

user.age = 17;
console.log(user.canVote);  // false

// Cleanup resources
user.dispose();
```

> **Note:** `dispose` is a reserved key and cannot be used as a property name in reactive objects.

### Reactive Arrays

```typescript
import { reactive } from '@esportsplus/reactivity';

let state = reactive({
    items: [1, 2, 3],
    total: () => state.items.reduce((a, b) => a + b, 0)
});

console.log(state.total);  // 6

state.items.push(4, 5);
console.log(state.total);  // 15

// Listen to array events
state.items.on('push', ({ items }) => {
    console.log('Added:', items);
});

// Cleanup resources
state.items.dispose();
```

### Async Computeds

Computed properties that return Promises are automatically unwrapped:

```typescript
import { reactive } from '@esportsplus/reactivity';

let state = reactive({
    userId: 1,
    user: async () => {
        let response = await fetch(`/api/users/${state.userId}`);
        return response.json();
    }
});

// Initially undefined while loading
console.log(state.user);  // undefined

// After promise resolves, value is available
// Changing userId triggers a new fetch
state.userId = 2;
```

### Effects

```typescript
import { dispose, effect, reactive } from '@esportsplus/reactivity';

let count = reactive(0);

let node = effect(() => {
    console.log('Count is:', count);
});

count = 1;  // logs: Count is: 1
count = 2;  // logs: Count is: 2

dispose(node);  // stops the effect
```

## Transformer Plugins

The library requires a build-time transformer to convert `reactive()` calls into optimized code. Two plugins are available:

### Vite Plugin

```typescript
// vite.config.ts
import { defineConfig } from 'vite';
import reactivity from '@esportsplus/reactivity/compiler/vite';

export default defineConfig({
    plugins: [
        reactivity()
    ]
});
```

### TypeScript Custom Transformer

For direct TypeScript compilation using `ttsc` or `ts-patch`:

```json
// tsconfig.json
{
    "compilerOptions": {
        "plugins": [
            { "transform": "@esportsplus/reactivity/compiler/tsc" }
        ]
    }
}
```

## How It Works

The transformer converts your code at compile time:

**Input:**
```typescript
let count = reactive(0);
let doubled = reactive(() => count * 2);

count = 5;
console.log(doubled);
```

**Output:**
```typescript
import { computed, read, signal, write } from '@esportsplus/reactivity';

let count = signal(0);
let doubled = computed(() => read(count) * 2);

write(count, 5);
console.log(read(doubled));
```

Reactive objects are transformed into classes:

**Input:**
```typescript
let user = reactive({
    name: 'John',
    greeting: () => `Hello, ${user.name}`
});
```

**Output:**
```typescript
class ReactiveObject_1 {
    #name = signal('John');
    #greeting = null;

    get name() { return read(this.#name); }
    set name(v) { write(this.#name, v); }
    get greeting() { return read(this.#greeting ??= computed(() => `Hello, ${this.name}`)); }

    dispose() {
        if (this.#greeting) dispose(this.#greeting);
    }
}

let user = new ReactiveObject_1();
```

## API Reference

### Core Functions

| Function | Description |
|----------|-------------|
| `reactive(value)` | Creates a signal from a primitive value (compile-time only) |
| `reactive(() => expr)` | Creates a computed value (compile-time only) |
| `reactive({...})` | Creates a reactive object with signals and computeds |
| `reactive([...])` | Creates a reactive array |
| `effect(fn, apply?)` | Runs a function that re-executes when dependencies change. Returns the effect's node (`Computed<T>`); stop it with `dispose(node)`. Optional `apply(value, prev)` runs untracked after each run with `fn`'s return value |
| `root(fn, owner?)` | Creates an untracked scope. If `fn` accepts an argument, a dispose function is provided. With `owner`, the scope belongs to that node instead of whatever is running: `root(() => …, owner)` runs `fn` owned by `owner` (to re-enter it after an `await`), `root((dispose) => …, owner)` creates a child root of `owner`. Reads stay untracked. Throws on a disposed owner |
| `owner()` | The node that owns what is created now: the running effect/computed, else the running root's scope, else `null`. Its `.owner` chain reaches every enclosing owner |
| `onCleanup(fn)` | Registers a cleanup function for the current effect/computed |

### Low-Level Functions

These operate directly on signal/computed nodes — the transformer emits them, and they can be called by hand:

| Function | Description |
|----------|-------------|
| `signal(value, equals?)` | Creates a raw signal. Optional `equals` comparator suppresses writes it deems equal (default `===`) |
| `computed(fn, equals?)` | Creates a raw computed. A `fn` returning a `Promise` or `AsyncIterable` becomes an async computed automatically (initial value `undefined`, unwrapped to `Settled<T>`). Optional `equals` comparator |
| `read(node)` | Reads a signal or computed value, subscribing the current scope |
| `write(signal, value)` | Sets a signal value |
| `peek(node)` | Reads a signal/computed's current value **without** subscribing (returns an up-to-date value even for a dirty computed) |
| `untrack(fn)` | Runs `fn` without tracking dependencies; returns `fn`'s result. Ownership is unchanged: effects, computeds, child roots and `onCleanup` created inside are owned by the running effect/computed (or the enclosing `root((dispose) => …)`) and torn down on its next re-run or dispose. Use a zero-arg `root(() => …)` for deliberately detached work |
| `batch(fn)` | Groups writes so dependent effects defer until `fn` returns; pair with `flush()` for a synchronous transaction |
| `flush()` | Synchronously settles all pending computed/effect updates |
| `dispose(node)` | Disposes a computed or effect node and its dependencies |
| `pause(effect)` | Stops an effect from running: a change that reaches it marks it stale instead. Called from inside the effect's own run, it abandons that run and keeps the dependencies the run had not read. Throws for a computed; a no-op on a disposed effect |
| `resume(effect)` | Lets a paused effect run again. If a change reached it while paused it runs once (on the next microtask, or now with `flush()`); otherwise nothing runs. Throws for a computed; a no-op on a disposed effect |
| `computed.invalidate(computed)` | Forces re-derivation of a computed on next read (re-dispatches an async computed's promise for a refetch) |
| `signal.selector(signal, key)` | Per-key selector: within a tracking scope, subscribes to whether `signal`'s value equals `key`, so only key-matching observers re-run on write (O(1) fan-out) |

### Type Guards

| Function | Description |
|----------|-------------|
| `isSignal(value)` | Checks if value is a Signal |
| `isComputed(value)` | Checks if value is a Computed |
| `isPromise(value)` | Checks if value is a Promise |

### Classes

For advanced use cases, the underlying classes are exported:

| Class | Description |
|-------|-------------|
| `ReactiveArray<T>` | Array subclass with reactivity and event dispatching. `new ReactiveArray(items?: T[])` takes the initial items as one array |
| `ReactiveObject<T>` | Base class for reactive objects |

### Constants

Symbol constants for type identification:

| Constant | Description |
|----------|-------------|
| `SIGNAL` | Symbol identifying Signal nodes |
| `COMPUTED` | Symbol identifying Computed nodes |
| `REACTIVE_ARRAY` | Symbol identifying ReactiveArray instances |
| `REACTIVE_OBJECT` | Symbol identifying ReactiveObject instances |

### Types

| Type | Description |
|------|-------------|
| `Signal<T>` | Signal node type |
| `Computed<T>` | Computed node type |
| `Settled<T>` | Resolved value type of a computed (unwraps `Promise<T>`/`AsyncIterable<T>` to `T`) |
| `SelectorSignal<T>` | Signal variant backing `signal.selector` per-key subscriptions |
| `Link` | Dependency graph link between nodes |
| `Reactive<T>` | Utility type for inferring reactive object/array types |

## ReactiveArray

### Methods

| Method | Description |
|--------|-------------|
| `clear()` | Removes all items, disposes nested reactive objects, and dispatches `clear` event |
| `concat(...items)` | Appends items **in place** (mutating, returns `this`). Unlike `Array.prototype.concat` |
| `dispatch(event, value?)` | Manually dispatches an event to registered listeners |
| `dispose()` | Disposes all nested reactive objects and empties the array |
| `on(event, listener)` | Subscribes to an array event. Deduplicates by reference |
| `once(event, listener)` | Subscribes to an event once |
| `reconcile(next)` | Brings the array to `next`: `splice` for items leaving (which are disposed) and arriving, one `sort` for those that stay but change order, so what is rendered for an item that stays is kept. Runs in linear time, skipping what matches at either end, and dispatches nothing when nothing changed. The array already holds `next` when its events are dispatched. Returns `this` |

All standard array methods (`push`, `pop`, `shift`, `unshift`, `splice`, `sort`, `reverse`) are overridden and trigger corresponding events. Empty calls to `push`, `unshift`, and `concat` are no-ops.

### Events

| Event | Payload | Description |
|-------|---------|-------------|
| `batch` | `ArrayOp<T>[]` | Every mutation of a task, in order, each as `{ op, ...payload }` of its event; delivered once inside the reactivity pass that follows (`flush()` settles it), outside any owner. A `clear` drops the mutations before it |
| `clear` | `undefined` | Array was cleared |
| `concat` | `{ items: T[] }` | Items were concatenated |
| `pop` | `{ item: T }` | Item was popped |
| `push` | `{ items: T[] }` | Items were pushed |
| `reverse` | `undefined` | Array was reversed |
| `set` | `{ index, item }` | Item was set at index |
| `shift` | `{ item: T }` | Item was shifted |
| `sort` | `{ order: number[] }` | Array was sorted (order maps new→old indices) |
| `splice` | `{ start, deleteCount, items }` | Array was spliced |
| `unshift` | `{ items: T[] }` | Items were unshifted |

## Architecture

- `src/system.ts` — the core signal/computed/effect engine: height-bucketed heap scheduler,
  generation-version dependency dedup (read-version dedup), and iterative (non-recursive)
  notify/update/dispose walks. Also supports async (Promise/AsyncIterable) computeds and
  per-key selector signals (`signal.selector`).
- `src/constants.ts` — shared state bitmasks and symbol constants consumed by every other module.
- `src/types.ts` — shared `Signal`/`Computed`/`Link`/`Reactive` types.
- `src/reactive/index.ts`, `src/reactive/array.ts`, `src/reactive/object.ts` — the runtime
  `reactive()` dispatch and the `ReactiveObject`/`ReactiveArray` classes it builds on.
- `src/compiler/*` — the build-time transform pipeline (`constants.ts`, `primitives.ts`,
  `object.ts`, `array.ts`, `index.ts`) plus the `plugins/tsc.ts` and `plugins/vite.ts`
  entrypoints that wire it into a build (see Transformer Plugins above).

## Development

```bash
pnpm install
pnpm build       # tsc -p tsconfig.build.json
pnpm typecheck   # tsc --noEmit over src, test and bench
pnpm lint        # oxlint, type-aware, warnings denied
pnpm test        # vitest run
pnpm bench       # vitest bench --run (add --reporter=verbose to print results when piped)
pnpm verify      # build, typecheck, lint and test
```

`agent:test` (`pnpm typecheck && vitest run`) and `agent:bench` (`vitest bench --run`) are the
CI-facing aliases of the same test/bench commands. `test/compiler/output.test.ts` pins whole
compiled modules; a compiler change that alters them must update the snapshot deliberately.

## Changes in 0.35.0

- `new ReactiveArray(items?)` takes an array instead of variadic items. `new ReactiveArray(5)` previously produced a length-5 holey array, and spreading large arrays overflowed the call stack.
- `root.disposables` is removed. `reactive()` now always registers its disposal with the enclosing effect or root scope.
- `ReactiveArray` listener errors are still detached but are now rethrown on a microtask instead of swallowed.
- `TransformResult` is no longer exported.

## License

MIT
