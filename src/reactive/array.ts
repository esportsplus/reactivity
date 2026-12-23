import { isArray } from '@esportsplus/utilities';
import { PACKAGE_NAME, REACTIVE_ARRAY } from '../constants';
import { dispose as disposeNode, effect, read, root, signal, write } from '../system';
import { isReactiveObject } from './object';
import type { Computed, Signal } from '../types';


// One mutation as the batch event reports it: the matching event's payload, named by 'op'
type ArrayOp<T> =
    | { items: T[]; op: 'concat' }
    | { deleteCount: number; items: T[]; op: 'splice'; start: number }
    | { items: T[]; op: 'push' }
    | { index: number; item: T; op: 'set' }
    | { items: T[]; op: 'unshift' }
    | { op: 'clear' }
    | { item: T; op: 'pop' }
    | { op: 'reverse' }
    | { item: T; op: 'shift' }
    | { op: 'sort'; order: number[] };

type Change<T> = Extract<ArrayOp<T>, { op: 'sort' | 'splice' }>;

type Events<T> = {
    // Every mutation of a task, in order, delivered once inside the reactivity pass that follows it (flush() settles
    // it); a clear drops the mutations before it
    batch: ArrayOp<T>[];
    clear: undefined,
    concat: {
        items: T[];
    };
    pop: {
        item: T;
    };
    push: {
        items: T[];
    };
    reverse: undefined;
    set: {
        index: number;
        item: T;
    };
    shift: {
        item: T;
    };
    sort: {
        order: number[];
    };
    splice: {
        deleteCount: number;
        items: T[];
        start: number;
    };
    unshift: {
        items: T[];
    };
};

type Listener<V> = {
    once?: boolean;
    (value: V): void;
};

type AnyListener<T> = Listener<Events<T>[keyof Events<T>]>;

type Listeners<T> = { [K in keyof Events<T>]?: (AnyListener<T> | null)[] };


// The changes that take the 'before' values of 'array' at 'start' to the 'after' values of 'next' there, and the values
// they remove: removals from the end, one sort of what stays, then insertions. 'tail' values follow, the same in both.
function diff<T>(array: T[], next: readonly T[], start: number, before: number, after: number, tail: number): { changes: Change<T>[]; removed: T[] } {
    // Where each value goes next, and from there where its next repeat goes
    let changes: Change<T>[] = [],
        kept = 0,
        last = -1,
        places = new Map<T, number>(),
        removed: T[] = [],
        repeats = new Int32Array(after),
        sorted = true,
        // One past where each place's value stands among the kept ones; 0 is a new value
        sources = new Int32Array(after);

    for (let i = after - 1; i >= 0; i--) {
        let value = next[start + i];

        repeats[i] = places.get(value) ?? -1;
        places.set(value, i);
    }

    for (let i = 0, run = 0; i <= before; i++) {
        let value = array[start + i],
            place = i < before ? places.get(value) ?? -1 : -1;

        if (i < before && place === -1) {
            removed.push(value);
            run++;
            continue;
        }

        if (run > 0) {
            changes.push({ deleteCount: run, items: [], op: 'splice', start: start + i - run });
            run = 0;
        }

        if (i === before) {
            break;
        }

        if (place < last) {
            sorted = false;
        }

        last = place;
        places.set(value, repeats[place]);
        sources[place] = ++kept;
    }

    if (kept === 0) {
        return { changes: [{ deleteCount: before, items: next.slice(start, start + after), op: 'splice', start }], removed };
    }

    // From the end, so a removal leaves the positions of those after it alone
    changes.reverse();

    if (!sorted) {
        let order: number[] = [];

        for (let i = 0; i < start; i++) {
            order.push(i);
        }

        for (let i = 0; i < after; i++) {
            if (sources[i] !== 0) {
                order.push(start + sources[i] - 1);
            }
        }

        for (let i = 0; i < tail; i++) {
            order.push(start + kept + i);
        }

        changes.push({ op: 'sort', order });
    }

    for (let i = 0; i < after; i++) {
        if (sources[i] !== 0) {
            continue;
        }

        let from = i;

        while (i < after && sources[i] === 0) {
            i++;
        }

        changes.push({ deleteCount: 0, items: next.slice(start + from, start + i), op: 'splice', start: start + from });
    }

    return { changes, removed };
}

function dispose(value: unknown) {
    if (isReactiveObject(value)) {
        (value as { dispose(): void }).dispose();
    }
}

// One element move of Array.prototype's algorithms: a hole moves as a hole
function move<T>(array: T[], from: number, to: number) {
    let value = array[from];

    // Only an undefined read can be a hole
    if (value !== undefined || from in array) {
        array[to] = value;
    }
    else {
        // oxlint-disable-next-line typescript/no-array-delete -- a hole must move as a hole, as the builtin does
        delete array[to];
    }
}

// Array.prototype.splice's element steps after the removal: `count` slots at `start` become `items`. Slots
// past the end are filled in ascending order, so a packed array stays packed.
function place<T>(array: T[], start: number, count: number, items: T[]) {
    let length = array.length,
        n = items.length,
        total = length - count + n;

    if (n < count) {
        for (let i = start + count; i < length; i++) {
            move(array, i, i - count + n);
        }
    }
    else if (n > count) {
        let shift = n - count;

        for (let i = length; i < total; i++) {
            if (i < start + n) {
                array[i] = items[i - start];
            }
            else {
                move(array, i - shift, i);
            }
        }

        for (let i = length - 1; i >= start + n; i--) {
            move(array, i - shift, i);
        }
    }

    for (let i = 0; i < n; i++) {
        array[start + i] = items[i];
    }

    // Trims what moved down, or restores a length a hole moved past the old end could not set
    if (array.length !== total) {
        array.length = total;
    }
}

// Array.prototype.sort's steps: present values sorted apart (a plain array sorts on the fast path), written
// back in order, holes left at the end
function rank<T>(array: T[], fn?: (a: T, b: T) => number) {
    let n = array.length,
        values: T[] = [];

    for (let i = 0; i < n; i++) {
        if (i in array) {
            values.push(array[i]);
        }
    }

    values.sort(fn);

    for (let i = 0, m = values.length; i < m; i++) {
        array[i] = values[i];
    }

    for (let i = values.length; i < n; i++) {
        // oxlint-disable-next-line typescript/no-array-delete -- holes sort to the end, as the builtin leaves them
        delete array[i];
    }
}

// Array.prototype.sort's comparison when none is given: the values' string forms, by code unit
function stringwise(a: unknown, b: unknown) {
    // oxlint-disable-next-line typescript/restrict-template-expressions -- ToString as the builtin applies it (a symbol throws, String() would not)
    let x = `${a}`,
        // oxlint-disable-next-line typescript/restrict-template-expressions -- as above
        y = `${b}`;

    return x < y ? -1 : x > y ? 1 : 0;
}

// Derived arrays (splice removals, map/filter/slice) must be plain Arrays: species-creating a
// ReactiveArray runs the reactive constructor per call and seeds _length from the length argument.
// V8 runs Array.prototype mutators on its generic path for an instance whose prototype is not
// Array.prototype, so mutations are spelled out as indexed reads and stores, which stay fast.
class ReactiveArray<T> extends Array<T> {

    private _length: Signal<number>;

    // The batch listeners' delivery: the mutations not yet delivered, and the effect that delivers them
    private batched: { ops: ArrayOp<T>[] | null; stop: Computed<unknown>; tick: Signal<number> } | null = null;

    private delivering = false;

    listeners: Listeners<T> = {};


    constructor(items?: readonly T[]) {
        super();

        let n = items ? items.length : 0;

        for (let i = 0; i < n; i++) {
            this[i] = items![i];
        }

        this._length = signal(n);
    }


    static get [Symbol.species]() {
        return Array;
    }


    get $length() {
        return read(this._length);
    }

    set $length(value: number) {
        if (value > this.length) {
            throw Error(`@esportsplus/reactivity: cannot set length to a value larger than the current length, use splice instead.`);
        }

        this.splice(value, this.length);
    }


    $set(i: number, value: T) {
        let prev = this[i];

        if (prev === value) {
            return;
        }

        let length = this.length;

        this[i] = value;

        if (i >= length) {
            write(this._length, i + 1);
        }

        if (this.listeners.set !== undefined) {
            this.dispatch('set', { index: i, item: value });
        }

        if (this.batched !== null) {
            this.record({ index: i, item: value, op: 'set' });
        }
        dispose(prev);
    }


    // Starts delivering batches: an effect of its own, outside any owner, since the array outlives whoever listens
    private batch() {
        let tick = signal(0);

        this.batched = {
            ops: null,
            stop: root(() => effect(() => {
                read(tick);

                let batched = this.batched,
                    ops = batched?.ops;

                if (!ops) {
                    return;
                }

                batched!.ops = null;
                this.delivering = true;

                try {
                    // What listeners build belongs to them, not to this effect
                    root(() => this.dispatch('batch', ops));
                }
                finally {
                    this.delivering = false;
                }

                // Disposing this effect inside its own run corrupts its dependency links, so the stop waits for the
                // run to end; a listener that joins meanwhile keeps it
                if (this.listeners.batch === undefined) {
                    queueMicrotask(() => {
                        if (this.listeners.batch === undefined) {
                            this.unbatch();
                        }
                    });
                }
            })),
            tick
        };
    }

    // Trims trailing empty slots; an event left with no listeners is deleted, so e.g. sort() skips computing its order
    private prune<K extends keyof Events<T>>(event: K, listeners: (AnyListener<T> | null)[]) {
        while (listeners.length && listeners[listeners.length - 1] === null) {
            listeners.pop();
        }

        if (listeners.length === 0 && this.listeners[event] === listeners) {
            delete this.listeners[event];
        }
    }

    private record(op: ArrayOp<T>) {
        let batched = this.batched;

        if (batched === null) {
            return;
        }

        if (op.op === 'clear' || batched.ops === null) {
            batched.ops = [op];
        }
        else {
            batched.ops.push(op);
        }

        write(batched.tick, batched.tick.value + 1);
    }

    private unbatch() {
        let batched = this.batched;

        if (batched !== null) {
            this.batched = null;
            disposeNode(batched.stop);
        }
    }


    clear() {
        this.dispose();
        write(this._length, 0);
        if (this.listeners.clear !== undefined) {
            this.dispatch('clear');
        }

        if (this.batched !== null) {
            this.record({ op: 'clear' });
        }
    }

    concat(...items: ConcatArray<T>[]): ReactiveArray<T>;
    concat(...items: (T | ConcatArray<T>)[]): ReactiveArray<T>;
    concat(...items: (T | ConcatArray<T>)[]) {
        let added: T[] = [];

        for (let i = 0, n = items.length; i < n; i++) {
            let item = items[i];

            if (isArray(item)) {
                for (let j = 0, o = item.length; j < o; j++) {
                    let value = item[j] as T;

                    added.push(value);
                    this[this.length] = value;
                }
            }
            else {
                added.push(item as T);
                this[this.length] = item as T;
            }
        }

        if (added.length) {
            write(this._length, this.length);
            if (this.listeners.concat !== undefined) {
                this.dispatch('concat', { items: added });
            }

            if (this.batched !== null) {
                this.record({ items: added, op: 'concat' });
            }
        }

        return this;
    }

    dispatch<K extends keyof Events<T>>(event: K, value?: Events<T>[K]) {
        let listeners = this.listeners[event];

        if (!listeners) {
            return;
        }

        let dirty = false,
            errors: unknown[] | null = null;

        // n is fixed: a listener unsubscribed mid-dispatch leaves a null (or, once trimmed, a missing) slot
        for (let i = 0, n = listeners.length; i < n; i++) {
            let listener = listeners[i];

            if (listener == null) {
                continue;
            }

            try {
                listener(value as Events<T>[K]);

                if (listener.once !== undefined) {
                    dirty = true;
                    listeners[i] = null;
                }
            }
            catch (e) {
                dirty = true;
                listeners[i] = null;
                (errors ??= []).push(e);
            }
        }

        if (dirty) {
            this.prune(event, listeners);
        }

        if (event === 'batch' && !this.delivering && this.listeners.batch === undefined) {
            this.unbatch();
        }

        if (errors !== null) {
            let error = errors.length === 1
                ? errors[0]
                : new AggregateError(errors, `${PACKAGE_NAME}: dispatch produced multiple errors`);

            queueMicrotask(() => {
                throw error;
            });
        }
    }

    dispose() {
        let length;

        while ((length = this.length)) {
            let i = length - 1;

            // Only a reactive object has anything to dispose: the plain values after the last one go in one
            // truncation, so it still sees the array shortened past it
            while (i >= 0 && !isReactiveObject(this[i])) {
                i--;
            }

            if (i !== length - 1) {
                this.length = i + 1;
            }

            if (i >= 0) {
                (super.pop() as { dispose(): void }).dispose();
            }
        }

        write(this._length, 0);
    }

    // Returns the unsubscribe. A listener already registered for the event is not added twice, and either
    // registration's unsubscribe removes it.
    on<K extends keyof Events<T>>(event: K, listener: Listener<Events<T>[K]>): VoidFunction {
        let entry = listener as AnyListener<T>,
            listeners = this.listeners[event];

        if (event === 'batch' && this.batched === null) {
            this.batch();
        }

        if (listeners === undefined) {
            this.listeners[event] = [entry];
        }
        else {
            let hole = listeners.length,
                registered = false;

            for (let i = 0, n = hole; i < n; i++) {
                let l = listeners[i];

                if (l === entry) {
                    registered = true;
                    break;
                }
                else if (l === null && hole === n) {
                    hole = i;
                }
            }

            if (!registered) {
                listeners[hole] = entry;
                this.prune(event, listeners);
            }
        }

        return () => {
            let current = this.listeners[event];

            if (current === undefined) {
                return;
            }

            let i = current.indexOf(entry);

            if (i !== -1) {
                current[i] = null;
                this.prune(event, current);
            }

            if (event === 'batch' && !this.delivering && this.listeners.batch === undefined) {
                this.unbatch();
            }
        };
    }

    once<K extends keyof Events<T>>(event: K, listener: Listener<Events<T>[K]>): VoidFunction {
        listener.once = true;

        return this.on(event, listener);
    }

    pop() {
        if (this.length === 0) {
            return undefined;
        }

        let item = super.pop() as T;

        dispose(item);
        write(this._length, this.length);
        if (this.listeners.pop !== undefined) {
            this.dispatch('pop', { item });
        }

        if (this.batched !== null) {
            this.record({ item, op: 'pop' });
        }

        return item;
    }

    push(...items: T[]) {
        if (!items.length) {
            return this.length;
        }

        let length = this.length;

        for (let i = 0, n = items.length; i < n; i++) {
            this[length++] = items[i];
        }

        write(this._length, length);

        if (this.listeners.push !== undefined) {
            this.dispatch('push', { items });
        }

        if (this.batched !== null) {
            this.record({ items, op: 'push' });
        }

        return length;
    }

    // Brings the array to 'next': values not in it leave (and are disposed), the ones that stay sort into its order, and
    // new ones go in, so whatever is bound to a value that stays is kept. Repeats pair up in order. The array is written
    // once, in linear time, and holds 'next' by the time the changes that lead there are dispatched.
    reconcile(next: readonly T[]) {
        let length = this.length,
            n = next.length,
            shorter = Math.min(length, n),
            start = 0,
            tail = 0;

        // What matches at either end stays out of the work, which is most of a list that changed in one place
        while (start < shorter && this[start] === next[start]) {
            start++;
        }

        if (start === length && start === n) {
            return this;
        }

        if (n === 0) {
            this.clear();

            return this;
        }

        while (tail < shorter - start && this[length - 1 - tail] === next[n - 1 - tail]) {
            tail++;
        }

        let after = n - tail - start,
            before = length - tail - start,
            changes: Change<T>[] = [],
            removed: T[] = [];

        if (after === 0 || before === 0) {
            for (let i = start, end = start + before; i < end; i++) {
                removed.push(this[i]);
            }

            changes.push({ deleteCount: before, items: next.slice(start, start + after), op: 'splice', start });
        }
        else {
            ({ changes, removed } = diff(this, next, start, before, after, tail));
        }

        // With the length unchanged, the tail is where it was
        for (let i = start, end = n === length ? start + after : n; i < end; i++) {
            this[i] = next[i];
        }

        this.length = n;
        write(this._length, n);

        for (let i = 0, m = removed.length; i < m; i++) {
            dispose(removed[i]);
        }

        for (let i = 0, m = changes.length; i < m; i++) {
            let change = changes[i];

            this.dispatch(change.op, change);
            this.record(change);
        }

        return this;
    }

    reverse() {
        for (let lower = 0, upper = this.length - 1; lower < upper; lower++, upper--) {
            let value = this[lower],
                within = value !== undefined || lower in this;

            move(this, upper, lower);

            if (within) {
                this[upper] = value;
            }
            else {
                // oxlint-disable-next-line typescript/no-array-delete -- a hole must move as a hole, as the builtin does
                delete this[upper];
            }
        }

        if (this.listeners.reverse !== undefined) {
            this.dispatch('reverse');
        }

        if (this.batched !== null) {
            this.record({ op: 'reverse' });
        }

        return this;
    }

    shift() {
        if (this.length === 0) {
            return undefined;
        }

        let item = this[0];

        place(this, 0, 1, []);
        dispose(item);
        write(this._length, this.length);
        if (this.listeners.shift !== undefined) {
            this.dispatch('shift', { item });
        }

        if (this.batched !== null) {
            this.record({ item, op: 'shift' });
        }

        return item;
    }

    sort(fn?: (a: T, b: T) => number) {
        if (this.listeners.sort === undefined && this.batched === null) {
            rank(this, fn);
        }
        else {
            let compare = fn ?? stringwise,
                n = this.length,
                // oxlint-disable-next-line unicorn/no-new-array -- preallocated to n, every slot is written next
                before = new Array(n) as T[],
                order: number[] = [],
                stored = 0;

            // The indices of the values sort, so the order comes out of the sort itself; undefineds and holes are
            // never compared, as the builtin never compares them
            for (let i = 0; i < n; i++) {
                let value = this[i];

                before[i] = value;

                if (value !== undefined) {
                    order.push(i);
                }
                else if (i in this) {
                    stored++;
                }
            }

            order.sort((a, b) => compare(before[a], before[b]));

            let m = order.length;

            for (let i = 0; i < m; i++) {
                this[i] = before[order[i]];
            }

            // Undefineds then holes end the array, as the builtin leaves them. The order does not tell a hole from an
            // undefined: their slots report the indices both came from, in index order.
            if (m < n) {
                for (let i = m, end = m + stored; i < end; i++) {
                    this[i] = undefined as T;
                }

                for (let i = m + stored; i < n; i++) {
                    // oxlint-disable-next-line typescript/no-array-delete -- holes sort to the end, as the builtin leaves them
                    delete this[i];
                }

                for (let i = 0; i < n; i++) {
                    if (before[i] === undefined) {
                        order.push(i);
                    }
                }
            }

            this.dispatch('sort', { order });
            this.record({ op: 'sort', order });
        }

        return this;
    }

    splice(start: number, deleteCount: number = this.length, ...items: T[]) {
        // Arguments resolve as Array.prototype.splice resolves them (negative, fractional and out-of-range
        // values clamped); listeners receive the resolved position and count, never the raw arguments
        let length = this.length,
            index = Math.trunc(start) || 0,
            resolved = index < 0 ? Math.max(length + index, 0) : Math.min(index, length),
            count = Math.min(Math.max(Math.trunc(deleteCount) || 0, 0), length - resolved),
            removed: T[] = [];

        for (let i = 0; i < count; i++) {
            if (resolved + i in this) {
                removed[i] = this[resolved + i];
            }
        }

        removed.length = count;

        if (items.length > 0 || count > 0) {
            place(this, resolved, count, items);
            write(this._length, this.length);

            for (let i = 0; i < count; i++) {
                dispose(removed[i]);
            }

            if (this.listeners.splice !== undefined) {
                this.dispatch('splice', { deleteCount: count, items, start: resolved });
            }

            if (this.batched !== null) {
                this.record({ deleteCount: count, items, op: 'splice', start: resolved });
            }
        }

        return removed;
    }

    unshift(...items: T[]) {
        if (!items.length) {
            return this.length;
        }

        place(this, 0, 0, items);

        let length = this.length;

        write(this._length, length);
        if (this.listeners.unshift !== undefined) {
            this.dispatch('unshift', { items });
        }

        if (this.batched !== null) {
            this.record({ items, op: 'unshift' });
        }

        return length;
    }
}

Object.defineProperty(ReactiveArray.prototype, REACTIVE_ARRAY, { value: true });


export { ReactiveArray };
export type { ArrayOp };
