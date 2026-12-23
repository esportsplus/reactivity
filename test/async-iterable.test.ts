import { describe, expect, it } from 'vitest';
import { computed, dispose, effect, read, root, signal, write } from '~/system';
import { tick } from './lib/wait-for';
import type { Computed } from '~/system';


// resolve() settle contract: fn returning undefined means "not ready yet, keep waiting"
// (asyncComputed nodes hold undefined pre-first-settle, so `() => read(wrapper)` composes
// naturally); the first non-undefined value resolves the returned promise, a throw rejects it.
//
// AsyncIterable tracking pin: an async generator's body runs synchronously up to its first
// await/yield INSIDE the factory's first next() call, under the polling effect's observer.
// Dependencies belong in the factory fn body, read synchronously BEFORE the iterable is
// returned — reads inside the generator body itself never link into the polling effect.
function gate(): { promise: Promise<void>; resolve: VoidFunction } {
    let resolveFn!: VoidFunction;

    let promise = new Promise<void>((res) => {
        resolveFn = res;
    });

    return { promise, resolve: resolveFn };
}


describe('asyncComputed AsyncIterable support', () => {
    it('yields land in order; return() fires on re-run', async () => {
        let allGates: ReturnType<typeof gate>[][] = [],
            calls = 0,
            node!: Computed<number | undefined>,
            returned = 0,
            s = signal(1);

        let feed = () => {
            calls++;

            let myGates = [gate(), gate()];

            allGates.push(myGates);

            return (async function* () {
                try {
                    await myGates[0].promise;
                    yield 1;

                    await myGates[1].promise;
                    yield 2;
                }
                finally {
                    returned++;
                }
            })();
        };

        root(() => {
            node = computed(() => {
                read(s);

                return feed();
            });
        });

        expect(calls).toBe(1);

        allGates[0][0].resolve();
        await tick();

        expect(read(node)).toBe(1);

        // Mid-iteration: generation 0's generator is suspended awaiting its second gate.
        // Re-run the factory before releasing it — the old iterator is abandoned.
        write(s, 2);
        await tick();

        expect(calls).toBe(2);

        // The abandoned generation-0 generator only unwinds once its own pending internal
        // await settles (async generator return() semantics) — release it to observe close.
        allGates[0][1].resolve();
        await tick();

        expect(returned).toBe(1);
    });

    it('return() fires on disposal', async () => {
        let allGates: ReturnType<typeof gate>[][] = [],
            node!: Computed<number | undefined>,
            returned = 0,
            s = signal(1),
            stopRoot!: VoidFunction;

        let feed = () => {
            let myGates = [gate(), gate()];

            allGates.push(myGates);

            return (async function* () {
                try {
                    await myGates[0].promise;
                    yield 1;

                    await myGates[1].promise;
                    yield 2;
                }
                finally {
                    returned++;
                }
            })();
        };

        root((dispose) => {
            stopRoot = dispose;

            node = computed(() => {
                read(s);

                return feed();
            });
        });

        let keeper = effect(() => {
            read(node);
        });

        allGates[0][0].resolve();
        await tick();

        expect(read(node)).toBe(1);

        // Mid-iteration: dispose while the generator is suspended awaiting its second gate.
        dispose(keeper);
        stopRoot();

        allGates[0][1].resolve();
        await tick();

        expect(returned).toBe(1);
        expect(read(node)).toBe(1);   // no further value landed
    });

    it('latest-wins across iterables: a stale yield from an abandoned iterator never lands', async () => {
        let allGates: ReturnType<typeof gate>[][] = [],
            calls = 0,
            node!: Computed<number | undefined>,
            s = signal(1);

        let feed = () => {
            calls++;

            let generation = calls,
                myGates = [gate(), gate()];

            allGates.push(myGates);

            return (async function* () {
                await myGates[0].promise;
                yield generation * 100;

                await myGates[1].promise;
                yield generation * 100 + 1;
            })();
        };

        root(() => {
            node = computed(() => {
                read(s);

                return feed();
            });
        });

        allGates[0][0].resolve();
        await tick();

        expect(read(node)).toBe(100);

        // Re-run before releasing generation 0's second gate — it becomes abandoned.
        write(s, 2);
        await tick();

        expect(calls).toBe(2);

        // Release the abandoned generation's pending gate: its stale second yield (101)
        // reaches step(), but the id !== v guard drops it before it ever touches node.
        allGates[0][1].resolve();
        await tick();

        expect(read(node)).toBe(100);

        // The fresh iterator still works normally.
        allGates[1][0].resolve();
        await tick();

        expect(read(node)).toBe(200);
    });

    it('a rejecting iterator step surfaces via the error contract', async () => {
        let node!: Computed<number | undefined>,
            rejectGate = gate();

        let feed = async function* () {
            yield 1;

            await rejectGate.promise;
            throw new Error('iterable step boom');
        };

        root(() => {
            node = computed(() => feed());
        });

        await tick();

        expect(read(node)).toBe(1);

        rejectGate.resolve();
        await tick();

        expect(() => read(node)).toThrow('iterable step boom');
    });

    it('a rejecting return() during disposal is not an unhandled rejection', async () => {
        let unhandled: unknown[] = [],
            listener = (reason: unknown) => {
                unhandled.push(reason);
            };

        process.on('unhandledRejection', listener);

        try {
            let iterable = {
                    [Symbol.asyncIterator]: () => ({
                        next: () => new Promise<IteratorResult<number>>(() => {}),
                        return: () => Promise.reject(new Error('cleanup boom'))
                    })
                },
                node!: Computed<number | undefined>,
                stopRoot!: VoidFunction;

            root((dispose) => {
                stopRoot = dispose;
                node = computed(() => iterable);
            });

            let keeper = effect(() => {
                read(node);
            });

            await tick();

            dispose(keeper);
            stopRoot();

            await tick();
            // oxlint-disable-next-line standards/no-fixed-sleep -- a turn of the event loop, unhandled rejections are reported after it
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(unhandled).toEqual([]);
        }
        finally {
            process.off('unhandledRejection', listener);
        }
    });
});
