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
