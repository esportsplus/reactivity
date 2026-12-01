import { describe, expect, it } from 'vitest';
import { ReactiveArray, ReactiveObject } from '~/reactive';
import { flush } from '~/system';


// One of every mutation, in a fixed order, on [1, 2, 3]
function mutate(arr: ReactiveArray<number>) {
    arr.push(4);
    arr.pop();
    arr.unshift(0);
    arr.shift();
    arr.$set(0, 9);
    arr.splice(1, 1, 7);
    arr.concat([5]);
    arr.reverse();
    arr.sort((a, b) => a - b);
    arr.clear();
}


describe('ReactiveArray event paths', () => {
    it('delivers each event to its own listener when nothing else listens', () => {
        let events = ['clear', 'concat', 'pop', 'push', 'reverse', 'set', 'shift', 'sort', 'splice', 'unshift'] as const;

        for (let i = 0, n = events.length; i < n; i++) {
            let arr = new ReactiveArray([1, 2, 3]),
                seen: unknown[] = [];

            arr.on(events[i], (value) => seen.push(value));
            mutate(arr);

            expect(seen, events[i]).toHaveLength(1);
        }
    });

    it('delivers event payloads unchanged', () => {
        let arr = new ReactiveArray([1, 2, 3]),
            seen: Record<string, unknown> = {};

        for (let event of ['clear', 'concat', 'pop', 'push', 'reverse', 'set', 'shift', 'sort', 'splice', 'unshift'] as const) {
            arr.on(event, (value) => { seen[event] = value; });
        }

        mutate(arr);

        expect(seen).toEqual({
            clear: undefined,
            concat: { items: [5] },
            pop: { item: 4 },
            push: { items: [4] },
            reverse: undefined,
            set: { index: 0, item: 9 },
            shift: { item: 0 },
            sort: { order: [1, 0, 2, 3] },
            splice: { deleteCount: 1, items: [7], start: 1 },
            unshift: { items: [0] }
        });
    });

    it('records every mutation for a batch listener when no event listener exists', () => {
        let arr = new ReactiveArray([1, 2, 3]),
            batches: unknown[][] = [];

        arr.on('batch', (ops) => batches.push(ops));

        arr.push(4);
        arr.pop();
        arr.unshift(0);
        arr.shift();
        arr.$set(0, 9);
        arr.splice(1, 1, 7);
        arr.concat([5]);
        arr.reverse();
        arr.sort((a, b) => a - b);
        flush();

        expect(batches).toEqual([[
            { items: [4], op: 'push' },
            { item: 4, op: 'pop' },
            { items: [0], op: 'unshift' },
            { item: 0, op: 'shift' },
            { index: 0, item: 9, op: 'set' },
            { deleteCount: 1, items: [7], op: 'splice', start: 1 },
            { items: [5], op: 'concat' },
            { op: 'reverse' },
            { op: 'sort', order: [1, 0, 2, 3] }
        ]]);

        arr.clear();
        flush();

        expect(batches[1]).toEqual([{ op: 'clear' }]);
    });

    it('a listener added by another event’s listener receives later mutations', () => {
        let arr = new ReactiveArray<number>(),
            pops: unknown[] = [];

        arr.once('push', () => {
            arr.on('pop', (value) => pops.push(value));
        });

        arr.push(1);
        arr.pop();

        expect(pops).toEqual([{ item: 1 }]);
    });
});


describe('ReactiveArray teardown order', () => {
    // A stand-in the array treats as a reactive object, reporting the array as its dispose runs
    let tracked = (arr: () => ReactiveArray<unknown>, log: unknown[], name: string) => {
        let object = new ReactiveObject({ name });

        object.dispose = () => {
            log.push([name, arr().length]);
        };

        return object;
    };

    it('disposes elements last to first, each seeing the array already shortened past it', () => {
        let arr: ReactiveArray<unknown>,
            log: unknown[] = [],
            get = () => arr;

        arr = new ReactiveArray<unknown>([tracked(get, log, 'a'), 1, 'x', tracked(get, log, 'b'), null, undefined, { plain: true }, tracked(get, log, 'c'), 2]);
        arr.dispose();

        expect(log).toEqual([['c', 7], ['b', 3], ['a', 0]]);
        expect(arr.length).toBe(0);
        expect(arr.$length).toBe(0);
    });

    it('clear() disposes the same way and then reports', () => {
        let arr: ReactiveArray<unknown>,
            log: unknown[] = [],
            get = () => arr;

        arr = new ReactiveArray<unknown>([1, tracked(get, log, 'a'), 2, tracked(get, log, 'b')]);
        arr.on('clear', () => log.push(['clear', arr.length]));
        arr.clear();

        expect(log).toEqual([['b', 3], ['a', 1], ['clear', 0]]);
    });

    it('empties arrays of plain values, holes included', () => {
        let arr = new ReactiveArray<unknown>([1, 'a', null, undefined, {}, []]);

        arr[9] = 5;
        arr.dispose();

        expect(arr.length).toBe(0);
        expect(Object.keys(arr).filter((key) => String(Number(key)) === key)).toEqual([]);

        arr.push(1);

        expect([...arr]).toEqual([1]);
    });

    it('keeps draining when an element’s dispose adds to the array', () => {
        let arr = new ReactiveArray<unknown>(),
            log: unknown[] = [],
            late = tracked(() => arr, log, 'late'),
            object = new ReactiveObject({});

        object.dispose = () => {
            log.push(['first', arr.length]);
            arr[arr.length] = 7;
            arr[arr.length] = late;
        };

        arr.push(1, object, 2);
        arr.dispose();

        expect(log).toEqual([['first', 1], ['late', 2]]);
        expect(arr.length).toBe(0);
    });

    it('pop() returns and disposes the last element', () => {
        let arr: ReactiveArray<unknown>,
            log: unknown[] = [],
            get = () => arr,
            last = tracked(get, log, 'last');

        arr = new ReactiveArray<unknown>([1, last]);

        expect(arr.pop()).toBe(last);
        expect(log).toEqual([['last', 1]]);
        expect(arr.pop()).toBe(1);
        expect(arr.pop()).toBe(undefined);
        expect(arr.length).toBe(0);
    });
});


// Holes and stored undefineds must move exactly as Array.prototype moves them
describe('ReactiveArray sparse arrays match Array', () => {
    let build = () => {
            let plain: unknown[] = [1, undefined, 3];

            plain[5] = 6;
            plain[6] = undefined;
            plain[9] = 10;

            let arr = new ReactiveArray<unknown>();

            for (let key of Object.keys(plain)) {
                arr[Number(key)] = plain[Number(key)];
            }

            return { arr, plain };
        },
        same = (arr: ReactiveArray<unknown>, plain: unknown[]) => {
            expect(arr.length).toBe(plain.length);
            expect(Object.keys(arr).filter((key) => String(Number(key)) === key)).toEqual(Object.keys(plain));

            for (let i = 0, n = plain.length; i < n; i++) {
                expect(arr[i], `index ${i}`).toBe(plain[i]);
            }
        };

    let operations: Record<string, (target: unknown[]) => unknown> = {
            'reverse': (target) => target.reverse(),
            'shift': (target) => target.shift(),
            'shift x3': (target) => [target.shift(), target.shift(), target.shift()],
            'splice grow': (target) => target.splice(2, 1, 'a', 'b', 'c'),
            'splice grow past end': (target) => target.splice(8, 0, 'a', 'b', 'c', 'd'),
            'splice insert': (target) => target.splice(4, 0, 'a'),
            'splice remove': (target) => target.splice(1, 4),
            'splice shrink': (target) => target.splice(0, 5, 'a'),
            'unshift': (target) => target.unshift('a', undefined, 'b')
        };

    for (let name in operations) {
        it(name, () => {
            let { arr, plain } = build();

            same(arr, plain);

            let a = operations[name](arr),
                b = operations[name](plain);

            if (name !== 'reverse') {
                expect(a).toEqual(b);
            }

            same(arr, plain);
        });
    }

    it('sort', () => {
        for (let fn of [undefined, (a: unknown, b: unknown) => (a as number) - (b as number)]) {
            let { arr, plain } = build();

            arr.on('sort', () => {});
            arr.sort(fn);
            plain.sort(fn);

            same(arr, plain);
        }
    });

    it('reverse of an odd and an even length', () => {
        for (let n of [4, 5]) {
            let arr = new ReactiveArray<unknown>(),
                plain: unknown[] = [];

            arr[0] = plain[0] = undefined;
            arr[n - 1] = plain[n - 1] = 'end';

            arr.reverse();
            plain.reverse();

            same(arr, plain);
        }
    });
});


// A sort reported through 'sort' or 'batch': order[i] is the index, before the sort, of the item now at i
describe('ReactiveArray sort order', () => {
    type Compare = ((a: any, b: any) => number) | undefined;

    // A copy of 'items' that keeps its holes
    let copy = (items: unknown[]) => {
            let plain: unknown[] = [];

            plain.length = items.length;

            for (let key of Object.keys(items)) {
                plain[Number(key)] = items[Number(key)];
            }

            return plain;
        },
        indices = (arr: unknown[]) => Object.keys(arr).filter((key) => String(Number(key)) === key),
        // 'order' is a permutation, and every present slot holds what was at order[i] (a hole reads as undefined)
        invariant = (arr: ReactiveArray<unknown>, before: unknown[], order: number[]) => {
            let n = before.length;

            expect(order).toHaveLength(n);
            expect(order.toSorted((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i));

            for (let i = 0; i < n; i++) {
                if (i in arr) {
                    expect(Object.is(arr[i], before[order[i]]), `index ${i}`).toBe(true);
                }
            }
        },
        // The order the Map-based implementation reported: equal values (SameValueZero) in index order
        reference = (before: unknown[], after: unknown[]) => {
            let buckets = new Map<unknown, number[]>(),
                order: number[] = [];

            for (let i = 0, n = before.length; i < n; i++) {
                let bucket = buckets.get(before[i]);

                if (bucket === undefined) {
                    buckets.set(before[i], [i]);
                }
                else {
                    bucket.push(i);
                }
            }

            for (let i = 0, n = after.length; i < n; i++) {
                order.push(buckets.get(after[i])!.shift()!);
            }

            return order;
        },
        same = (arr: ReactiveArray<unknown>, plain: unknown[]) => {
            expect(arr.length).toBe(plain.length);
            expect(indices(arr)).toEqual(indices(plain));

            for (let i = 0, n = plain.length; i < n; i++) {
                expect(arr[i], `index ${i}`).toBe(plain[i]);
            }
        },
        // Sorts a ReactiveArray of 'items' with one listener of 'via', returning the reported order
        sort = (items: unknown[], fn: Compare, via: 'batch' | 'sort') => {
            let arr = new ReactiveArray<unknown>(),
                before = copy(items),
                calls: unknown[] = [],
                order: number[] | null = null;

            for (let key of Object.keys(items)) {
                arr[Number(key)] = items[Number(key)];
            }

            arr.length = items.length;

            if (via === 'sort') {
                arr.on('sort', (e) => { order = e.order; });
            }
            else {
                arr.on('batch', (ops) => {
                    for (let i = 0, n = ops.length; i < n; i++) {
                        let op = ops[i];

                        if (op.op === 'sort') {
                            order = op.order;
                        }
                    }
                });
            }

            arr.sort(fn && ((a, b) => {
                calls.push(a, b);

                return fn(a, b);
            }));
            flush();

            expect(calls.includes(undefined)).toBe(false);

            return { arr, before, order: order! };
        };

    let byKey = (a: { k: number }, b: { k: number }) => a.k - b.k,
        numeric = (a: number, b: number) => a - b,
        o = { k: 2 },
        p = { k: 0 },
        q = { k: 1 };

    let holes = (n: number) => {
            let items: unknown[] = [];

            items.length = n;

            return items;
        };

    // Pseudo-random, so a run repeats
    let random = (seed: number) => () => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;

            return seed / 0x7fffffff;
        },
        // 'at' values, with a hole at every i % 7 === 3 and an undefined at every i % 5 === 1
        sparse = (n: number, at: (i: number) => unknown) => {
            let items = holes(n);

            for (let i = 0; i < n; i++) {
                if (i % 7 !== 3) {
                    items[i] = i % 5 === 1 ? undefined : at(i);
                }
            }

            return items;
        };

    let consistent: Record<string, { fn: Compare; items: unknown[] }> = {
            'default comparator, numbers': { fn: undefined, items: [10, 9, 1, 100, 2, 9, 1] },
            'default comparator, strings': { fn: undefined, items: ['pear', 'apple', 'fig', 'apple', 'banana'] },
            'descending numbers': { fn: (a: number, b: number) => b - a, items: [5, 3, 9, 1, 3, 7, 1, 0] },
            'empty': { fn: numeric, items: [] },
            'equal keys, different objects': {
                fn: byKey,
                items: [{ k: 1 }, { k: 0 }, { k: 1 }, { k: 2 }, { k: 0 }, { k: 1 }]
            },
            'numbers': { fn: numeric, items: [5, 3, 9, 1, 3, 7, 1, 0] },
            'numbers, 10 distinct of 100': { fn: numeric, items: Array.from({ length: 100 }, (_, i) => (i * 37) % 10) },
            'objects, same reference repeated': { fn: byKey, items: [o, p, o, q, p, o, { k: 1 }] },
            'only holes': { fn: numeric, items: holes(3) },
            'only undefineds': { fn: numeric, items: [undefined, undefined] },
            'signed zeros, equal to the comparator': { fn: numeric, items: [0, -0, 1, -0, 0] },
            'sparse numbers': { fn: numeric, items: sparse(30, (i) => (i * 13) % 9) },
            'sparse numbers, default comparator': { fn: undefined, items: sparse(30, (i) => (i * 13) % 9) },
            'sparse objects': { fn: byKey, items: sparse(30, (i) => ({ k: (i * 13) % 4 })) }
        };

    let inconsistent: Record<string, () => (a: any, b: any) => number> = {
            'always -1': () => () => -1,
            'always 1': () => () => 1,
            'NaN': () => () => NaN,
            'non-transitive': () => (a: { k: number }, b: { k: number }) => (((a.k - b.k) % 3) + 3) % 3 === 1 ? -1 : 1,
            'random': () => {
                let next = random(7);

                return () => next() - 0.5;
            }
        };

    for (let via of ['sort', 'batch'] as const) {
        describe(`via ${via}`, () => {
            for (let name in consistent) {
                it(`${name}: sorts as Array does, reporting the order the Map did`, () => {
                    let { fn, items } = consistent[name],
                        { arr, before, order } = sort(items, fn, via);

                    same(arr, copy(items).sort(fn));
                    expect(order).toEqual(reference(before, [...arr]));
                    invariant(arr, before, order);
                });
            }

            it('reports undefineds and holes as one group at the end, in index order', () => {
                let items: unknown[] = [];

                items[1] = undefined;
                items[2] = 2;
                items[4] = 1;
                items.length = 6;

                let { arr, order } = sort(items, numeric, via);

                expect([...arr]).toEqual([1, 2, undefined, undefined, undefined, undefined]);
                expect(indices(arr)).toEqual(['0', '1', '2']);
                expect(order).toEqual([4, 2, 0, 1, 3, 5]);
            });

            // The Map took +0 and -0 for one key, so it reported a -0 sorted ahead of a +0 as the +0's index
            it('pairs signed zeros the comparator tells apart with where each went', () => {
                let negative = (v: number) => Object.is(v, -0) ? 0 : 1,
                    fn = (a: number, b: number) => negative(a) - negative(b),
                    items = [0, -0, 1, 0, -0],
                    { arr, before, order } = sort(items, fn, via);

                same(arr, items.toSorted(fn));
                invariant(arr, before, order);
                expect(order).toEqual([1, 4, 0, 2, 3]);
            });

            for (let name in inconsistent) {
                for (let n of [10, 100, 1000]) {
                    it(`${name} comparator, ${n} items: a permutation, reported`, () => {
                        let items = sparse(n, (i) => ({ k: (i * 31) % 17 })),
                            { arr, before, order } = sort(items, inconsistent[name](), via),
                            values = items.filter((v) => v !== undefined),
                            m = values.length;

                        expect(arr.length).toBe(n);
                        expect(indices(arr)).toHaveLength(indices(items).length);
                        expect(new Set(arr.slice(0, m))).toEqual(new Set(values));

                        for (let i = m; i < n; i++) {
                            expect(arr[i], `index ${i}`).toBe(undefined);
                        }

                        invariant(arr, before, order);
                    });
                }
            }

            it('leaves the array as it was, and reports nothing, when the comparator throws', () => {
                let arr = new ReactiveArray([3, 1, 2]),
                    seen: unknown[] = [];

                arr.on(via, (value: unknown) => { seen.push(value); });

                expect(() => arr.sort(() => { throw new Error('compare'); })).toThrow('compare');
                flush();

                expect([...arr]).toEqual([3, 1, 2]);
                expect(seen).toEqual([]);
            });
        });
    }
});
