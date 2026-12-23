import { describe, expect, it, vi } from 'vitest';
import { dispose, effect, flush, owner, read, root, signal, write } from '~/system';
import { ReactiveArray } from '~/reactive/array';
import { ReactiveObject } from '~/reactive/object';
import reactive from '~/reactive/index';
import { captureUncaught } from '../lib/uncaught';


describe('ReactiveArray', () => {
    describe('constructor', () => {
        it('creates empty array', () => {
            let arr = new ReactiveArray<number>();

            expect(arr.length).toBe(0);
            expect(arr.$length).toBe(0);
        });

        it('creates array with initial items', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            expect(arr.length).toBe(3);
            expect(arr[0]).toBe(1);
            expect(arr[1]).toBe(2);
            expect(arr[2]).toBe(3);
        });

        it('$length is reactive', async () => {
            let arr = new ReactiveArray([1, 2, 3]),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([3]);

            arr.push(4);
            await Promise.resolve();

            expect(lengths).toEqual([3, 4]);
        });

        it('a single numeric item does not create holes', () => {
            let arr = reactive([5]);

            expect([...arr]).toEqual([5]);
            expect(arr.length).toBe(1);
            expect((arr as unknown as { $length: number }).$length).toBe(1);
        });

        it('empty and multi-item reactive arrays are unchanged', () => {
            expect([...reactive([])]).toEqual([]);
            expect([...reactive([1, 2, 3])]).toEqual([1, 2, 3]);
        });

        it('does not overflow the stack for a large array', () => {
            let arr = new ReactiveArray(Array.from({ length: 500000 }, () => 0));

            expect(arr.length).toBe(500000);
            expect(arr.$length).toBe(500000);
        });
    });


    describe('$set', () => {
        it('sets value at index', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.$set(1, 20);

            expect(arr[1]).toBe(20);
        });

        it('skips if same value', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                dispatched = false;

            arr.on('set', () => { dispatched = true; });
            arr.$set(0, 1);

            expect(dispatched).toBe(false);
        });

        it('dispatches set event', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                events: { index: number; item: number }[] = [];

            arr.on('set', (e) => { events.push(e); });
            arr.$set(0, 10);

            expect(events).toEqual([{ index: 0, item: 10 }]);
        });

        it('updates length when setting beyond current length', async () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.$set(5, 99);

            expect(arr[5]).toBe(99);
        });

        it('$set beyond length updates $length reactively', async () => {
            let arr = new ReactiveArray([1, 2, 3]),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([3]);

            arr.$set(5, 99);
            await Promise.resolve();

            expect(arr.length).toBe(6);
            expect(arr[5]).toBe(99);
            expect(lengths).toEqual([3, 6]);
        });

        it('$set creates sparse array and updates reactive $length', async () => {
            let arr = new ReactiveArray<number>(),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([0]);

            arr.$set(100, 42);
            await Promise.resolve();

            // Value is set at index 100
            expect(arr[100]).toBe(42);

            // Native length becomes 101 via Array behavior
            expect(arr.length).toBe(101);

            // Reactive $length updated correctly
            expect(lengths).toEqual([0, 101]);

            // Intermediate indices are empty (sparse)
            expect(arr[0]).toBe(undefined);
            expect(arr[50]).toBe(undefined);
            expect(arr[99]).toBe(undefined);
        });

        it('$set with negative index does not affect length', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.$set(-1 as any, 42);

            expect(arr.length).toBe(3);
            expect(arr.$length).toBe(3);
            expect((arr as any)[-1]).toBe(42);
        });

        it('$set at large index updates $length', async () => {
            let arr = new ReactiveArray([1, 2, 3]),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([3]);

            arr.$set(10000, 99);
            await Promise.resolve();

            expect(arr.length).toBe(10001);
            expect(lengths).toEqual([3, 10001]);
        });
    });


    describe('$length', () => {
        it('getter returns reactive length', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            expect(arr.$length).toBe(3);
        });

        it('setter truncates array via splice', () => {
            let arr = new ReactiveArray([1, 2, 3, 4, 5]);

            arr.$length = 2;

            expect(arr.length).toBe(2);
            expect(arr[0]).toBe(1);
            expect(arr[1]).toBe(2);
        });

        it('throws when setting length larger than current', () => {
            let arr = new ReactiveArray([1, 2]);

            expect(() => { arr.$length = 5; }).toThrow();
        });
    });


    describe('push', () => {
        it('adds items', () => {
            let arr = new ReactiveArray<number>();

            arr.push(1, 2, 3);

            expect(arr.length).toBe(3);
            expect(arr[0]).toBe(1);
        });

        it('returns new length', () => {
            let arr = new ReactiveArray([1]);

            expect(arr.push(2, 3)).toBe(3);
        });

        it('dispatches push event', () => {
            let arr = new ReactiveArray<number>(),
                pushed: number[][] = [];

            arr.on('push', (e) => { pushed.push(e.items); });
            arr.push(1, 2);

            expect(pushed).toEqual([[1, 2]]);
        });

        it('no-op for empty push', () => {
            let arr = new ReactiveArray([1]),
                dispatched = false;

            arr.on('push', () => { dispatched = true; });
            arr.push();

            expect(dispatched).toBe(false);
        });

        it('updates reactive length', async () => {
            let arr = new ReactiveArray<number>(),
                lengths: number[] = [];

            effect(() => { lengths.push(arr.$length); });
            arr.push(1);
            await Promise.resolve();

            expect(lengths).toEqual([0, 1]);
        });
    });


    describe('pop', () => {
        it('removes last item', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            expect(arr.pop()).toBe(3);
            expect(arr.length).toBe(2);
        });

        it('returns undefined for empty array', () => {
            let arr = new ReactiveArray<number>();

            expect(arr.pop()).toBe(undefined);
        });

        it('dispatches pop event', () => {
            let arr = new ReactiveArray([1, 2]),
                events: { item: number }[] = [];

            arr.on('pop', (e) => { events.push(e); });
            arr.pop();

            expect(events).toEqual([{ item: 2 }]);
        });

        it('does not dispatch for empty array', () => {
            let arr = new ReactiveArray<number>(),
                dispatched = false;

            arr.on('pop', () => { dispatched = true; });
            arr.pop();

            expect(dispatched).toBe(false);
        });

        // An element's value says nothing about whether one was removed: listeners (e.g. a rendered
        // list) must see every removal or they desync from the array
        it('dispatches when popping an explicit undefined value', () => {
            let arr = new ReactiveArray<number | undefined>([1, undefined]),
                events: { item: number | undefined }[] = [];

            arr.on('pop', (e) => { events.push(e); });
            let item = arr.pop();

            expect(item).toBe(undefined);
            expect(arr.length).toBe(1);
            expect(events).toEqual([{ item: undefined }]);
        });

        it('updates reactive length when popping an explicit undefined value', async () => {
            let arr = new ReactiveArray<number | undefined>([1, undefined]),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([2]);

            arr.pop();
            await Promise.resolve();

            expect(lengths).toEqual([2, 1]);
        });
    });


    describe('shift', () => {
        it('removes first item', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            expect(arr.shift()).toBe(1);
            expect(arr.length).toBe(2);
            expect(arr[0]).toBe(2);
        });

        it('returns undefined for empty array', () => {
            let arr = new ReactiveArray<number>();

            expect(arr.shift()).toBe(undefined);
        });

        it('dispatches shift event', () => {
            let arr = new ReactiveArray([10, 20]),
                events: { item: number }[] = [];

            arr.on('shift', (e) => { events.push(e); });
            arr.shift();

            expect(events).toEqual([{ item: 10 }]);
        });

        it('dispatches when shifting an explicit undefined value', () => {
            let arr = new ReactiveArray<number | undefined>([undefined, 1, 2]),
                events: { item: number | undefined }[] = [];

            arr.on('shift', (e) => { events.push(e); });
            let item = arr.shift();

            expect(item).toBe(undefined);
            expect(arr.length).toBe(2);
            expect(arr[0]).toBe(1);
            expect(events).toEqual([{ item: undefined }]);
        });

        it('updates reactive length when shifting an explicit undefined value', async () => {
            let arr = new ReactiveArray<number | undefined>([undefined, 1, 2]),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([3]);

            arr.shift();
            await Promise.resolve();

            expect(lengths).toEqual([3, 2]);
        });

        it('does not dispatch when shifting an empty array', () => {
            let arr = new ReactiveArray<number>(),
                dispatched = false;

            arr.on('shift', () => { dispatched = true; });

            expect(arr.shift()).toBe(undefined);
            expect(dispatched).toBe(false);
        });
    });


    describe('unshift', () => {
        it('adds items to front', () => {
            let arr = new ReactiveArray<number>();

            arr.push(3);
            arr.unshift(1, 2);

            expect(arr[0]).toBe(1);
            expect(arr[1]).toBe(2);
            expect(arr[2]).toBe(3);
        });

        it('returns new length', () => {
            let arr = new ReactiveArray([1]);

            expect(arr.unshift(0)).toBe(2);
        });

        it('dispatches unshift event', () => {
            let arr = new ReactiveArray<number>(),
                events: number[][] = [];

            arr.on('unshift', (e) => { events.push(e.items); });
            arr.unshift(1, 2);

            expect(events).toEqual([[1, 2]]);
        });

        it('no-op for empty unshift', async () => {
            let arr = new ReactiveArray([1, 2]),
                dispatched = false,
                lengths: number[] = [];

            arr.on('unshift', () => { dispatched = true; });

            effect(() => { lengths.push(arr.$length); });

            expect(lengths).toEqual([2]);

            let result = arr.unshift();

            await Promise.resolve();

            expect(result).toBe(2);
            expect(dispatched).toBe(false);
            expect(lengths).toEqual([2]);
        });
    });


    describe('splice', () => {
        it('removes items', () => {
            let arr = new ReactiveArray([1, 2, 3, 4, 5]);

            let removed = arr.splice(1, 2);

            expect([...removed]).toEqual([2, 3]);
            expect(arr.length).toBe(3);
        });

        it('inserts items', () => {
            let arr = new ReactiveArray([1, 4, 5]);

            arr.splice(1, 0, 2, 3);

            expect([...arr]).toEqual([1, 2, 3, 4, 5]);
        });

        it('replaces items', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.splice(1, 1, 20);

            expect([...arr]).toEqual([1, 20, 3]);
        });

        it('dispatches splice event', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                events: { start: number; deleteCount: number; items: number[] }[] = [];

            arr.on('splice', (e) => { events.push(e); });
            arr.splice(1, 1, 20, 30);

            expect(events).toEqual([{ deleteCount: 1, items: [20, 30], start: 1 }]);
        });

        it('no event when nothing changes', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                dispatched = false;

            arr.on('splice', () => { dispatched = true; });
            arr.splice(1, 0);

            expect(dispatched).toBe(false);
        });

        it('splice with start beyond array length removes nothing', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                dispatched = false;

            arr.on('splice', () => { dispatched = true; });

            let removed = arr.splice(100, 1);

            expect([...removed]).toEqual([]);
            expect([...arr]).toEqual([1, 2, 3]);
            expect(dispatched).toBe(false);
        });

        it('splice with negative start dispatches the resolved start', () => {
            let arr = new ReactiveArray([1, 2, 3, 4, 5]),
                events: { start: number; deleteCount: number; items: number[] }[] = [];

            arr.on('splice', (e) => { events.push(e); });

            let removed = arr.splice(-2, 1);

            expect([...removed]).toEqual([4]);
            expect([...arr]).toEqual([1, 2, 3, 5]);
            expect(events).toEqual([{ deleteCount: 1, items: [], start: 3 }]);
        });

        it('splice dispatches the count actually removed, not the requested count', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                events: { start: number; deleteCount: number; items: number[] }[] = [];

            arr.on('splice', (e) => { events.push(e); });
            arr.splice(1, 100);

            expect([...arr]).toEqual([1]);
            expect(events).toEqual([{ deleteCount: 2, items: [], start: 1 }]);
        });

        it('splice clamps an out-of-range or fractional start the way Array.prototype.splice does', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                events: { start: number; deleteCount: number; items: number[] }[] = [];

            arr.on('splice', (e) => { events.push(e); });
            arr.splice(100, 0, 4);
            arr.splice(-100, 0, 0);
            arr.splice(1.9, 0, 9);

            expect([...arr]).toEqual([0, 9, 1, 2, 3, 4]);
            expect(events).toEqual([
                { deleteCount: 0, items: [4], start: 3 },
                { deleteCount: 0, items: [0], start: 0 },
                { deleteCount: 0, items: [9], start: 1 }
            ]);
        });
    });


    describe('concat', () => {
        it('appends arrays', () => {
            let arr = new ReactiveArray([1, 2]);

            arr.concat([3, 4], [5]);

            expect([...arr]).toEqual([1, 2, 3, 4, 5]);
        });

        it('appends single values', () => {
            let arr = new ReactiveArray<number>();

            arr.push(1);
            arr.concat([2], [3]);

            expect([...arr]).toEqual([1, 2, 3]);
        });

        it('returns this (mutating)', () => {
            let arr = new ReactiveArray([1]);
            let result = arr.concat([2]);

            expect(result).toBe(arr);
        });

        it('dispatches concat event', () => {
            let arr = new ReactiveArray<number>(),
                events: number[][] = [];

            arr.on('concat', (e) => { events.push(e.items); });
            arr.concat([1, 2], [3]);

            expect(events).toEqual([[1, 2, 3]]);
        });

        it('no event when nothing added', () => {
            let arr = new ReactiveArray([1]),
                dispatched = false;

            arr.on('concat', () => { dispatched = true; });
            arr.concat([]);

            expect(dispatched).toBe(false);
        });

        it('concat with mixed arrays and single primitive values', () => {
            let arr = new ReactiveArray([1, 2]),
                events: number[][] = [];

            arr.on('concat', (e) => { events.push(e.items); });
            arr.concat([3, 4], 5 as any, [6]);

            expect([...arr]).toEqual([1, 2, 3, 4, 5, 6]);
            expect(events).toEqual([[3, 4, 5, 6]]);
        });
    });


    describe('reconcile', () => {
        // Replays reported changes on a copy, as a renderer does
        function follow<T>(arr: ReactiveArray<T>) {
            let copy = [...arr],
                ops: string[] = [];

            arr.on('batch', (batch) => {
                for (let op of batch) {
                    ops.push(op.op);

                    if (op.op === 'splice') {
                        copy.splice(op.start, op.deleteCount, ...op.items);
                    }
                    else if (op.op === 'sort') {
                        copy = op.order.map((i) => copy[i]);
                    }
                    else if (op.op === 'clear') {
                        copy = [];
                    }
                }
            });

            return { copy: () => copy, ops };
        }

        it('moves kept items in one sort', () => {
            let arr = new ReactiveArray(['a', 'b', 'c', 'd']),
                { copy, ops } = follow(arr);

            expect(arr.reconcile(['d', 'a', 'c', 'b'])).toBe(arr);
            flush();

            expect([...arr]).toEqual(['d', 'a', 'c', 'b']);
            expect(copy()).toEqual(['d', 'a', 'c', 'b']);
            expect(ops).toEqual(['sort']);
        });

        it('removes, sorts, then inserts', () => {
            let arr = new ReactiveArray([1, 2, 3, 4, 5]),
                { copy, ops } = follow(arr);

            arr.reconcile([5, 9, 8, 1, 4, 7]);
            flush();

            expect([...arr]).toEqual([5, 9, 8, 1, 4, 7]);
            expect(copy()).toEqual([5, 9, 8, 1, 4, 7]);
            expect(ops).toEqual(['splice', 'sort', 'splice', 'splice']);
            expect(arr.$length).toBe(6);
        });

        it('reports nothing when nothing changed', () => {
            let arr = new ReactiveArray([1, 2, 3]),
                { ops } = follow(arr);

            arr.reconcile([1, 2, 3]);
            flush();

            expect(ops).toEqual([]);
        });

        it('swaps wholly different items in one splice, and clears for none', () => {
            let arr = new ReactiveArray([1, 2]),
                { copy, ops } = follow(arr);

            arr.reconcile([3, 4, 5]);
            flush();
            arr.reconcile([]);
            flush();

            expect(copy()).toEqual([]);
            expect(arr.length).toBe(0);
            expect(ops).toEqual(['splice', 'clear']);
        });

        it('takes itself', () => {
            let arr = new ReactiveArray([1, 2]);

            arr.reconcile(arr);

            expect([...arr]).toEqual([1, 2]);
        });

        it('disposes only the items that leave', () => {
            let a = new ReactiveObject({ n: 1 }),
                b = new ReactiveObject({ n: 2 }),
                c = new ReactiveObject({ n: 3 }),
                spies = [a, b, c].map((item) => vi.spyOn(item, 'dispose')),
                arr = new ReactiveArray([a, b, c]);

            arr.reconcile([c, a]);

            expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 1, 0]);
        });

        it('matches any target, repeats and undefined included', () => {
            let seed = 7,
                random = (n: number) => (seed = seed * 16807 % 2147483647) % n,
                list = () => Array.from({ length: random(9) }, () => random(7) || undefined);

            for (let i = 0; i < 2000; i++) {
                let arr = new ReactiveArray(list()),
                    { copy } = follow(arr),
                    next = list();

                arr.reconcile(next);
                flush();

                expect([...arr]).toEqual(next);
                expect(copy()).toEqual(next);
            }
        });
    });

    describe('reverse', () => {
        it('reverses in place', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.reverse();

            expect([...arr]).toEqual([3, 2, 1]);
        });

        it('returns this', () => {
            let arr = new ReactiveArray([1, 2]);

            expect(arr.reverse()).toBe(arr);
        });

        it('dispatches reverse event', () => {
            let arr = new ReactiveArray([1, 2]),
                dispatched = false;

            arr.on('reverse', () => { dispatched = true; });
            arr.reverse();

            expect(dispatched).toBe(true);
        });
    });


    describe('sort', () => {
        it('sorts in place', () => {
            let arr = new ReactiveArray([3, 1, 2]);

            arr.sort((a, b) => a - b);

            expect([...arr]).toEqual([1, 2, 3]);
        });

        it('returns this', () => {
            let arr = new ReactiveArray([3, 1]);

            expect(arr.sort()).toBe(arr);
        });

        it('dispatches sort event with order', () => {
            let arr = new ReactiveArray([3, 1, 2]),
                order: number[] = [];

            arr.on('sort', (e) => { order = e.order; });
            arr.sort((a, b) => a - b);

            // Before: [3, 1, 2] (indices 0, 1, 2)
            // After:  [1, 2, 3] → 1 was at index 1, 2 was at index 2, 3 was at index 0
            expect(order).toEqual([1, 2, 0]);
        });

        it('handles duplicates in sort', () => {
            let arr = new ReactiveArray([2, 1, 2]),
                order: number[] = [];

            arr.on('sort', (e) => { order = e.order; });
            arr.sort((a, b) => a - b);

            expect([...arr]).toEqual([1, 2, 2]);
            expect(order).toEqual([1, 0, 2]);
        });

        it('order maps duplicate values stably (first stays first)', () => {
            let arr = new ReactiveArray([3, 1, 3, 2]),
                order: number[] = [];

            arr.on('sort', (e) => { order = e.order; });
            arr.sort((a, b) => a - b);

            expect([...arr]).toEqual([1, 2, 3, 3]);
            expect(order).toEqual([1, 3, 0, 2]);
        });

        it('all-equal array yields identity order', () => {
            let arr = new ReactiveArray([5, 5, 5]),
                order: number[] = [];

            arr.on('sort', (e) => { order = e.order; });
            arr.sort((a, b) => a - b);

            expect(order).toEqual([0, 1, 2]);
        });

        it('sort preserves object references', () => {
            let a = { id: 3 },
                b = { id: 1 },
                c = { id: 2 },
                arr = new ReactiveArray([a, b, c]);

            arr.sort((x, y) => x.id - y.id);

            // Sorted order: b(1), c(2), a(3) — same object references
            expect(arr[0]).toBe(b);
            expect(arr[1]).toBe(c);
            expect(arr[2]).toBe(a);
        });
    });


    describe('clear', () => {
        it('empties array', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.clear();

            expect(arr.length).toBe(0);
        });

        it('dispatches clear event', () => {
            let arr = new ReactiveArray([1, 2]),
                dispatched = false;

            arr.on('clear', () => { dispatched = true; });
            arr.clear();

            expect(dispatched).toBe(true);
        });

        it('updates reactive length to 0', async () => {
            let arr = new ReactiveArray([1, 2, 3]),
                lengths: number[] = [];

            effect(() => { lengths.push(arr.$length); });
            arr.clear();
            await Promise.resolve();

            expect(lengths).toEqual([3, 0]);
        });
    });


    describe('dispose', () => {
        it('empties array', () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.dispose();

            expect(arr.length).toBe(0);
        });

        it('sets reactive length to 0', async () => {
            let arr = new ReactiveArray([1, 2, 3]);

            arr.dispose();

            expect(arr.$length).toBe(0);
        });
    });


    describe('event system', () => {
        it('on registers listener', () => {
            let arr = new ReactiveArray<number>(),
                calls = 0;

            arr.on('push', () => { calls++; });
            arr.push(1);
            arr.push(2);

            expect(calls).toBe(2);
        });

        it('on prevents duplicate listeners', () => {
            let arr = new ReactiveArray<number>(),
                calls = 0;

            let fn = () => { calls++; };

            arr.on('push', fn);
            arr.on('push', fn);
            arr.push(1);

            expect(calls).toBe(1);
        });

        it('on returns an unsubscribe that stops the listener', () => {
            let arr = new ReactiveArray<number>(),
                calls = 0,
                off = arr.on('push', () => { calls++; });

            arr.push(1);
            off();
            arr.push(2);
            off();

            expect(calls).toBe(1);
        });

        it('a listener unsubscribing during dispatch does not disturb the others', () => {
            let arr = new ReactiveArray<number>(),
                calls: string[] = [],
                offB: VoidFunction = () => {},
                offA = arr.on('push', () => {
                    calls.push('a');
                    offA();
                    offB();
                });

            offB = arr.on('push', () => { calls.push('b'); });
            arr.on('push', () => { calls.push('c'); });
            arr.push(1);
            arr.push(2);

            expect(calls).toEqual(['a', 'c', 'c']);
        });

        it('deletes the event once its last listener unsubscribes', () => {
            let arr = new ReactiveArray<number>(),
                a = arr.on('push', () => {}),
                b = arr.on('push', () => {});

            a();

            expect(arr.listeners.push!.filter(Boolean)).toHaveLength(1);

            b();

            expect('push' in arr.listeners).toBe(false);

            arr.once('push', () => {});
            arr.push(1);

            expect('push' in arr.listeners).toBe(false);
        });

        it('sorts without computing an order once no sort listener remains', () => {
            let arr = new ReactiveArray<number>([3, 1, 2]),
                calls = 0,
                off = arr.on('sort', () => { calls++; });

            arr.sort((a, b) => a - b);
            off();

            let dispatch = vi.spyOn(arr, 'dispatch');

            arr.sort((a, b) => b - a);

            expect(calls).toBe(1);
            expect([...arr]).toEqual([3, 2, 1]);
            expect('sort' in arr.listeners).toBe(false);
            expect(dispatch).not.toHaveBeenCalled();
        });

        it('once fires only once', () => {
            let arr = new ReactiveArray<number>(),
                calls = 0;

            arr.once('push', () => { calls++; });
            arr.push(1);
            arr.push(2);

            expect(calls).toBe(1);
        });

        it('listener errors surface asynchronously and the listener is removed', async () => {
            let arr = new ReactiveArray<number>(),
                calls = 0,
                captured = await captureUncaught(() => {
                    arr.on('push', () => { throw new Error('reactivity: test'); });
                    arr.on('push', () => { calls++; });

                    arr.push(1);
                    arr.push(2);
                });

            expect(calls).toBe(2);
            expect(captured.length).toBe(1);
            expect((captured[0] as Error).message).toBe('reactivity: test');
        });

        it('null slots reused for new listeners', async () => {
            let arr = new ReactiveArray<number>(),
                fn1 = () => { throw new Error('reactivity: remove me'); },
                fn2 = vi.fn();

            let captured = await captureUncaught(() => {
                arr.on('push', fn1);
                arr.push(1); // fn1 throws and gets nulled
            });

            expect(captured.length).toBe(1);

            arr.on('push', fn2);
            arr.push(2);

            expect(fn2).toHaveBeenCalledTimes(1);
        });

        it('multiple listeners removed via errors, new listeners fill holes in order', async () => {
            let arr = new ReactiveArray<number>(),
                err1 = () => { throw new Error('reactivity: err1'); },
                err2 = () => { throw new Error('reactivity: err2'); },
                fn3 = vi.fn();

            let captured = await captureUncaught(() => {
                arr.on('push', err1);
                arr.on('push', err2);
                arr.on('push', fn3);
                arr.push(1); // err1 and err2 throw, slots 0 and 1 nulled
            });

            expect(fn3).toHaveBeenCalledTimes(1);
            expect(captured.length).toBe(1);
            expect(captured[0]).toBeInstanceOf(AggregateError);
            expect((captured[0] as AggregateError).errors.length).toBe(2);

            let fn4 = vi.fn(),
                fn5 = vi.fn();

            arr.on('push', fn4); // fills hole at slot 0
            arr.on('push', fn5); // fills hole at slot 1
            arr.push(2);

            expect(fn3).toHaveBeenCalledTimes(2);
            expect(fn4).toHaveBeenCalledTimes(1);
            expect(fn5).toHaveBeenCalledTimes(1);
        });

        it('trailing null slots cleaned after dispatch', async () => {
            let arr = new ReactiveArray<number>(),
                fn1 = vi.fn(),
                err2 = () => { throw new Error('reactivity: remove'); };

            let captured = await captureUncaught(() => {
                arr.on('push', fn1);
                arr.on('push', err2);

                // Before dispatch: listeners = [fn1, err2] (length 2)
                arr.push(1); // err2 throws → nulled → trailing null cleaned
            });

            // Trailing null should be cleaned, so internal array length is 1
            expect(arr.listeners['push']!.length).toBe(1);
            expect(fn1).toHaveBeenCalledTimes(1);
            expect(captured.length).toBe(1);
        });

        it('on() inserts after trailing nulls cleaned from dispatch', async () => {
            let arr = new ReactiveArray<number>(),
                fn1 = vi.fn(),
                fn2 = () => { throw new Error('reactivity: err2'); },
                fn3 = () => { throw new Error('reactivity: err3'); };

            let captured = await captureUncaught(() => {
                arr.on('push', fn1);
                arr.on('push', fn2);
                arr.on('push', fn3);

                // Dispatch: fn2 and fn3 throw → nulled → trailing nulls cleaned
                // listeners = [fn1, null, null] → cleanup → [fn1]
                arr.push(1);
            });

            expect(fn1).toHaveBeenCalledTimes(1);
            expect(arr.listeners['push']!.length).toBe(1);
            expect(captured[0]).toBeInstanceOf(AggregateError);

            // Register fn4 — should append at index 1 (no holes left)
            let fn4 = vi.fn();

            arr.on('push', fn4);

            expect(arr.listeners['push']!.length).toBe(2);

            // Both fn1 and fn4 called on next push
            arr.push(2);

            expect(fn1).toHaveBeenCalledTimes(2);
            expect(fn4).toHaveBeenCalledTimes(1);
        });
    });


    describe('reactive() entry point', () => {
        it('creates ReactiveArray via reactive()', () => {
            let arr = reactive([1, 2, 3]);

            expect(arr).toBeInstanceOf(ReactiveArray);
            expect(arr.length).toBe(3);
            expect([...arr]).toEqual([1, 2, 3]);
        });

        it('supports all array operations', () => {
            let arr = reactive([1, 2, 3]);

            arr.push(4, 5);

            expect([...arr]).toEqual([1, 2, 3, 4, 5]);

            arr.pop();

            expect([...arr]).toEqual([1, 2, 3, 4]);

            arr.shift();

            expect([...arr]).toEqual([2, 3, 4]);

            arr.unshift(0);

            expect([...arr]).toEqual([0, 2, 3, 4]);
        });

        it('$set via reactive array', () => {
            let arr = reactive([1, 2, 3]);

            arr.$set(0, 100);

            expect(arr[0]).toBe(100);
        });

        it('splice via reactive()', () => {
            let arr = reactive(['a', 'b', 'c', 'd', 'e']);

            let removed = arr.splice(1, 2);

            expect([...removed]).toEqual(['b', 'c']);
            expect([...arr]).toEqual(['a', 'd', 'e']);

            arr.splice(1, 0, 'x', 'y');

            expect([...arr]).toEqual(['a', 'x', 'y', 'd', 'e']);
        });

        it('sort and reverse via reactive()', () => {
            let arr = reactive([3, 1, 4, 1, 5, 9, 2, 6]);

            arr.sort((a, b) => a - b);

            expect([...arr]).toEqual([1, 1, 2, 3, 4, 5, 6, 9]);

            arr.reverse();

            expect([...arr]).toEqual([9, 6, 5, 4, 3, 2, 1, 1]);
        });

        it('concat with mixed args via reactive()', () => {
            let arr = reactive([1, 2]);

            arr.concat([3, 4]);

            expect([...arr]).toEqual([1, 2, 3, 4]);

            arr.concat([5], [6, 7]);

            expect([...arr]).toEqual([1, 2, 3, 4, 5, 6, 7]);
        });

        it('events via reactive()', () => {
            let arr = reactive([1, 2, 3]),
                pushEvents: number[][] = [],
                popEvents: { item: number }[] = [],
                setEvents: { index: number; item: number }[] = [];

            arr.on('push', (e) => { pushEvents.push(e.items); });
            arr.on('pop', (e) => { popEvents.push(e); });
            arr.on('set', (e) => { setEvents.push(e); });

            arr.push(4, 5);
            arr.pop();
            arr.$set(0, 100);

            expect(pushEvents).toEqual([[4, 5]]);
            expect(popEvents).toEqual([{ item: 5 }]);
            expect(setEvents).toEqual([{ index: 0, item: 100 }]);
        });

        it('clear via reactive()', () => {
            let arr = reactive([1, 2, 3, 4, 5]);

            expect(arr.length).toBe(5);

            arr.clear();

            expect(arr.length).toBe(0);
            expect([...arr]).toEqual([]);
        });

        it('reactive length tracking in effects', async () => {
            let arr = reactive([1, 2, 3]),
                lengths: number[] = [];

            effect(() => {
                lengths.push(arr.$length);
            });

            expect(lengths).toEqual([3]);

            arr.push(4);
            await Promise.resolve();

            expect(lengths).toEqual([3, 4]);

            arr.pop();
            await Promise.resolve();

            expect(lengths).toEqual([3, 4, 3]);

            arr.splice(0, 1);
            await Promise.resolve();

            expect(lengths).toEqual([3, 4, 3, 2]);
        });
    });


    describe('dispose with ReactiveObjects', () => {
        it('dispose() calls dispose on each ReactiveObject element', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                c = new ReactiveObject({ z: 3 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose'),
                spyC = vi.spyOn(c, 'dispose');

            let arr = new ReactiveArray<ReactiveObject<any>>([a, b, c]);

            arr.dispose();

            expect(spyA).toHaveBeenCalledTimes(1);
            expect(spyB).toHaveBeenCalledTimes(1);
            expect(spyC).toHaveBeenCalledTimes(1);
            expect(arr.length).toBe(0);
        });

        it('clear() calls dispose on each ReactiveObject element', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose');

            let arr = new ReactiveArray<ReactiveObject<any>>([a, b]);

            arr.clear();

            expect(spyA).toHaveBeenCalledTimes(1);
            expect(spyB).toHaveBeenCalledTimes(1);
            expect(arr.length).toBe(0);
        });

        it('pop() calls dispose on removed ReactiveObject', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose');

            let arr = new ReactiveArray<ReactiveObject<any>>([a, b]);

            arr.pop();

            expect(spyB).toHaveBeenCalledTimes(1);
            expect(spyA).not.toHaveBeenCalled();
            expect(arr.length).toBe(1);
        });

        it('shift() calls dispose on removed ReactiveObject', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose');

            let arr = new ReactiveArray<ReactiveObject<any>>([a, b]);

            arr.shift();

            expect(spyA).toHaveBeenCalledTimes(1);
            expect(spyB).not.toHaveBeenCalled();
            expect(arr.length).toBe(1);
        });

        it('splice() calls dispose on removed ReactiveObject elements', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                c = new ReactiveObject({ z: 3 }),
                d = new ReactiveObject({ w: 4 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose'),
                spyC = vi.spyOn(c, 'dispose'),
                spyD = vi.spyOn(d, 'dispose');

            let arr = new ReactiveArray<ReactiveObject<any>>([a, b, c, d]);

            arr.splice(1, 2);

            expect(spyB).toHaveBeenCalledTimes(1);
            expect(spyC).toHaveBeenCalledTimes(1);
            expect(spyA).not.toHaveBeenCalled();
            expect(spyD).not.toHaveBeenCalled();
            expect(arr.length).toBe(2);
        });

        it('splice() does not dispose inserted ReactiveObjects', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                replacement = new ReactiveObject({ r: 99 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose'),
                spyR = vi.spyOn(replacement, 'dispose');

            let arr = new ReactiveArray<ReactiveObject<any>>([a, b]);

            arr.splice(0, 1, replacement);

            expect(spyA).toHaveBeenCalledTimes(1);
            expect(spyB).not.toHaveBeenCalled();
            expect(spyR).not.toHaveBeenCalled();
            expect(arr.length).toBe(2);
        });

        it('$set() disposes the replaced ReactiveObject', () => {
            let a = new ReactiveObject({ x: 1 }),
                b = new ReactiveObject({ y: 2 }),
                spyA = vi.spyOn(a, 'dispose'),
                spyB = vi.spyOn(b, 'dispose'),
                arr = new ReactiveArray<ReactiveObject<any>>([a]);

            arr.$set(0, b);

            expect(spyA).toHaveBeenCalledTimes(1);
            expect(spyB).not.toHaveBeenCalled();
            expect(arr[0]).toBe(b);
        });

        it('does not dispose non-ReactiveObject elements', () => {
            let obj = { dispose: vi.fn() };

            let arr = new ReactiveArray<any>([1, 'str', obj]);

            arr.dispose();

            expect(obj.dispose).not.toHaveBeenCalled();
            expect(arr.length).toBe(0);
        });
    });
});

describe('ReactiveArray batch', () => {
    // Disposed links go back to a shared pool; a node disposed mid-run then walks pooled links
    let pool = () => {
        let a = signal(0),
            b = signal(0),
            c = signal(0);

        dispose(root(() => effect(() => read(a) + read(b) + read(c))));
    };

    it('delivers every mutation of a task once, in order, in the pass that follows', async () => {
        let arr = new ReactiveArray([1, 2, 3]),
            batches: unknown[][] = [];

        arr.on('batch', (ops) => batches.push(ops));
        arr.push(4);
        arr.$set(0, 9);
        arr.splice(1, 1, 7, 8);
        arr.pop();

        expect(batches).toEqual([]);

        await Promise.resolve();

        expect(batches).toEqual([[
            { items: [4], op: 'push' },
            { index: 0, item: 9, op: 'set' },
            { deleteCount: 1, items: [7, 8], op: 'splice', start: 1 },
            { item: 4, op: 'pop' }
        ]]);
    });

    it('settles through flush()', () => {
        let arr = new ReactiveArray<number>(),
            batches: unknown[][] = [];

        arr.on('batch', (ops) => batches.push(ops));
        arr.push(1, 2);
        flush();

        expect(batches).toEqual([[{ items: [1, 2], op: 'push' }]]);
    });

    it('drops the mutations before a clear', () => {
        let arr = new ReactiveArray([1]),
            batches: unknown[][] = [];

        arr.on('batch', (ops) => batches.push(ops));
        arr.push(2);
        arr.clear();
        arr.unshift(5);
        flush();

        expect(batches).toEqual([[{ op: 'clear' }, { items: [5], op: 'unshift' }]]);
    });

    it('reports the order of a sort, and reverse, shift and concat', () => {
        let arr = new ReactiveArray([3, 1, 2]),
            batches: unknown[][] = [];

        arr.on('batch', (ops) => batches.push(ops));
        arr.sort((a, b) => a - b);
        arr.reverse();
        arr.shift();
        arr.concat([9]);
        flush();

        expect(batches).toEqual([[
            { op: 'sort', order: [1, 2, 0] },
            { op: 'reverse' },
            { item: 3, op: 'shift' },
            { items: [9], op: 'concat' }
        ]]);
    });

    it('runs listeners outside any owner, and stops delivering once the last one leaves', () => {
        let arr = new ReactiveArray<number>(),
            seen: unknown[] = [],
            stop = arr.on('batch', () => seen.push(owner()));

        arr.push(1);
        flush();
        stop();
        arr.push(2);
        flush();

        expect(seen).toEqual([null]);
    });

    it('delivers mutations made inside an effect within the same pass', () => {
        let arr = new ReactiveArray<number>(),
            batches: unknown[][] = [],
            s = signal(0);

        arr.on('batch', (ops) => batches.push(ops));

        let stop = root(() => effect(() => {
            if (read(s)) {
                arr.push(read(s));
            }
        }));

        write(s, 5);
        flush();
        dispose(stop);

        expect(batches).toEqual([[{ items: [5], op: 'push' }]]);
    });

    it('keeps delivering to later listeners after the last one throws and is dropped', async () => {
        pool();

        let arr = new ReactiveArray<number>(),
            batches: unknown[][] = [],
            lengths: number[] = [],
            stop = root(() => effect(() => { lengths.push(arr.$length); }));

        let captured = await captureUncaught(() => {
            arr.on('batch', () => { throw new Error('reactivity: batch'); });
            arr.push(1);
            flush();
        });

        arr.on('batch', (ops) => batches.push(ops));
        arr.push(2);
        flush();
        dispose(stop);

        expect(captured.map((e) => (e as Error).message)).toEqual(['reactivity: batch']);
        expect(batches).toEqual([[{ items: [2], op: 'push' }]]);
        expect(lengths).toEqual([0, 1, 2]);
    });

    it('keeps delivering to later listeners after the last one unsubscribes itself during dispatch', async () => {
        pool();

        let arr = new ReactiveArray<number>(),
            batches: unknown[][] = [],
            first: unknown[][] = [],
            lengths: number[] = [],
            stop = root(() => effect(() => { lengths.push(arr.$length); })),
            unsubscribe = arr.on('batch', (ops) => {
                first.push(ops);
                unsubscribe();
            });

        arr.push(1);
        flush();
        await Promise.resolve();

        arr.push(2);
        flush();

        arr.on('batch', (ops) => batches.push(ops));
        arr.push(3);
        flush();
        dispose(stop);

        expect(first).toEqual([[{ items: [1], op: 'push' }]]);
        expect(batches).toEqual([[{ items: [3], op: 'push' }]]);
        expect(lengths).toEqual([0, 1, 2, 3]);
    });

    it('keeps the delivering effect when a listener joins before the stop runs', () => {
        let arr = new ReactiveArray<number>(),
            batches: unknown[][] = [],
            unsubscribe = arr.on('batch', () => {
                unsubscribe();
                arr.on('batch', (ops) => batches.push(ops));
            });

        arr.push(1);
        flush();
        arr.push(2);
        flush();

        expect(batches).toEqual([[{ items: [2], op: 'push' }]]);
    });
});
