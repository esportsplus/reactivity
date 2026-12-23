import { describe, expect, it } from 'vitest';
import { computed, dispose, effect, onCleanup, read, root, signal, write } from '~/system';
import { ReactiveArray } from '~/reactive/array';
import { ReactiveObject } from '~/reactive/object';
import { waitFor } from './lib/wait-for';


// These tests validate effect patterns from the compiler integration tests,
// including cleanup tracking, root scope, and multi-object dependencies.

describe('effect patterns', () => {
    describe('basic effect lifecycle', () => {
        it('effect runs on creation and updates', async () => {
            let s = signal(0),
                runs = 0;

            let node = effect(() => {
                read(s);
                runs++;
            });

            expect(runs).toBe(1);

            write(s, 1);
            await Promise.resolve();

            write(s, 2);
            await Promise.resolve();

            write(s, 3);
            await Promise.resolve();

            expect(runs).toBe(4);

            dispose(node);

            write(s, 4);
            write(s, 5);
            await Promise.resolve();

            expect(runs).toBe(4);
        });
    });


    describe('cleanup tracking', () => {
        it('counts cleanup calls across re-runs', async () => {
            let s = signal(0),
                cleanupCalls = 0,
                effectValues: number[] = [];

            let node = effect(() => {
                let current = read(s);

                effectValues.push(current);

                onCleanup(() => {
                    cleanupCalls++;
                });
            });

            expect(effectValues).toEqual([0]);
            expect(cleanupCalls).toBe(0);

            write(s, 1);
            await Promise.resolve();

            expect(effectValues).toEqual([0, 1]);
            expect(cleanupCalls).toBe(1);

            write(s, 2);
            await Promise.resolve();

            expect(effectValues).toEqual([0, 1, 2]);
            expect(cleanupCalls).toBe(2);

            dispose(node);

            expect(cleanupCalls).toBe(3);
        });
    });


    describe('effect with computed', () => {
        it('effect tracks computed property updates', async () => {
            let s = signal(10),
                doubled = computed(() => read(s) * 2),
                reads = 0,
                values: number[] = [];

            effect(() => {
                reads++;
                values.push(read(doubled));
            });

            expect(reads).toBe(1);
            expect(values).toEqual([20]);

            write(s, 20);
            await Promise.resolve();

            expect(reads).toBe(2);
            expect(values).toEqual([20, 40]);

            write(s, 30);
            await Promise.resolve();

            expect(reads).toBe(3);
            expect(values).toEqual([20, 40, 60]);
        });
    });


    describe('root scope', () => {
        it('root with reactive object and effect inside', async () => {
            let rootDisposed = false,
                effectRuns = 0;

            let result = root((dispose) => {
                let s = signal(1),
                    obj = new ReactiveObject({
                        doubled: () => read(s) * 2
                    }) as any;

                effect(() => {
                    effectRuns++;
                    read(s);
                });

                expect(effectRuns).toBe(1);
                expect(obj.doubled).toBe(2);

                write(s, 5);

                onCleanup(() => {
                    rootDisposed = true;
                });

                dispose();

                return 'root result';
            });

            expect(result).toBe('root result');
            expect(rootDisposed).toBe(true);
        });
    });


    describe('multiple object dependencies', () => {
        it('effect tracks properties from multiple objects', async () => {
            let obj1 = new ReactiveObject({ x: 1 }) as any,
                obj2 = new ReactiveObject({ y: 2 }) as any,
                obj3 = new ReactiveObject({ z: 3 }) as any,
                _runs = 0,
                sums: number[] = [];

            effect(() => {
                _runs++;
                sums.push(obj1.x + obj2.y + obj3.z);
            });

            expect(sums).toEqual([6]);

            obj1.x = 10;
            await Promise.resolve();

            expect(sums).toEqual([6, 15]);

            obj2.y = 20;
            await Promise.resolve();

            expect(sums).toEqual([6, 15, 33]);

            obj3.z = 30;
            await Promise.resolve();

            expect(sums).toEqual([6, 15, 33, 60]);
        });
    });


    describe('effect with reactive array', () => {
        it('effect tracks array length changes', async () => {
            let arr = new ReactiveArray([1, 2, 3]),
                _runs = 0,
                lengths: number[] = [];

            effect(() => {
                _runs++;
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

    describe('writes across an async boundary in a reaction', () => {
        it('a write before the await propagates in the current flush; a write after the await propagates once settled', async () => {
            let post = signal(0),
                postSeen: number[] = [],
                pre = signal(0),
                preSeen: number[] = [],
                trigger = signal(0);

            root(() => {
                effect(() => {
                    preSeen.push(read(pre));
                });

                effect(() => {
                    postSeen.push(read(post));
                });

                // Reaction writes `pre` synchronously (before the await) and `post` in the
                // deferred continuation (after the await) — reactively's before/after-await case
                effect(() => {
                    let v = read(trigger);

                    if (v > 0) {
                        write(pre, v);
                        setTimeout(() => write(post, v * 10), 10);
                    }
                });
            });

            // Baseline: observers hold the initial 0
            expect(preSeen).toEqual([0]);
            expect(postSeen).toEqual([0]);

            write(trigger, 1);
            await Promise.resolve();
            await Promise.resolve();

            // Before-await write already landed; after-await write still pending
            expect(preSeen).toEqual([0, 1]);
            expect(postSeen).toEqual([0]);

            await waitFor(() => postSeen.length === 2, 'after-await write lands (post=10)');

            // After-await write lands once the boundary settles
            expect(postSeen).toEqual([0, 10]);

            write(trigger, 2);
            await Promise.resolve();
            await Promise.resolve();

            expect(preSeen).toEqual([0, 1, 2]);
            expect(postSeen).toEqual([0, 10]);

            await waitFor(() => postSeen.length === 3, 'second after-await write lands (post=20)');

            expect(postSeen).toEqual([0, 10, 20]);
        });
    });
});


describe('effect apply phase', () => {
    it('apply receives (value, prev) after each run', async () => {
        let calls: [number, number | undefined][] = [],
            s = signal(1);

        effect(
            () => read(s),
            (value, prev) => {
                calls.push([value, prev]);
            }
        );

        expect(calls).toEqual([[1, undefined]]);

        write(s, 2);
        await Promise.resolve();

        expect(calls).toEqual([[1, undefined], [2, 1]]);

        write(s, 3);
        await Promise.resolve();

        expect(calls).toEqual([[1, undefined], [2, 1], [3, 2]]);
    });

    it('apply runs untracked — its reads do not subscribe', async () => {
        let applied: number[] = [],
            runs = 0,
            s = signal(1),
            t = signal(100);

        effect(
            () => {
                runs++;

                return read(s);
            },
            (value) => {
                applied.push(value + read(t));
            }
        );

        expect(runs).toBe(1);
        expect(applied).toEqual([101]);

        // apply read t untracked, so writing t must NOT re-run the effect
        write(t, 200);
        await Promise.resolve();

        expect(runs).toBe(1);
        expect(applied).toEqual([101]);

        // writing s re-runs fn; apply then reads the current t (200)
        write(s, 2);
        await Promise.resolve();

        expect(runs).toBe(2);
        expect(applied).toEqual([101, 202]);
    });
});


describe('scheduling from a top-level creation run', () => {
    it('a write issued by a top-level effect creation propagates', async () => {
        let runs = 0,
            s = signal(0);

        effect(() => {
            read(s);
            runs++;
        });

        effect(() => {
            write(s, 5);
        });

        await waitFor(() => runs === 2, 'the reader re-runs');

        expect(read(s)).toBe(5);
    });

    it('a deferred inner effect created by a top-level effect creation runs', async () => {
        let inner = 0,
            s = signal(0);

        effect(() => {
            read(s);

            effect(() => {
                inner++;
            });
        });

        await waitFor(() => inner === 1, 'the inner effect runs');
    });
});


describe('deferred inner effects', () => {
    // The parent tracks a dependency before creating the inner effect, so the inner effect's creation run is deferred.
    // That run sets its first value; it must not count as a change the parent depends on, or the parent re-runs,
    // creates a new inner effect, and loops. The guard ends such a loop so a regression fails instead of hanging.
    it('an inner effect returning a value does not re-run its parent', async () => {
        let inner = 0,
            outer = 0,
            s = signal(0);

        effect(() => {
            read(s);
            outer++;

            if (outer > 20) {
                return;
            }

            effect(() => {
                inner++;

                return true;
            });
        });

        await waitFor(() => inner >= 1, 'the inner effect runs');
        await Promise.resolve();
        await Promise.resolve();

        expect(outer).toBe(1);
        expect(inner).toBe(1);

        write(s, 1);
        await waitFor(() => outer === 2, 'the parent re-runs on its own dependency');
        await Promise.resolve();
        await Promise.resolve();

        expect(outer).toBe(2);
        expect(inner).toBe(2);
    });

    it('an inner effect with an apply phase does not re-run its parent', async () => {
        let applied: boolean[] = [],
            outer = 0,
            path = signal('/');

        effect(() => {
            read(path);
            outer++;

            if (outer > 20) {
                return;
            }

            effect(() => read(path) === '/', (home) => {
                applied.push(home);
            });
        });

        await waitFor(() => applied.length >= 1, 'the inner effect applies');
        await Promise.resolve();
        await Promise.resolve();

        expect(outer).toBe(1);
        expect(applied).toEqual([true]);
    });

    it('a parent that reads its inner effect gets its value, once, and follows it', async () => {
        let inner = 0,
            other = signal(0),
            outer = 0,
            s = signal(1),
            seen: (number | undefined)[] = [];

        effect(() => {
            read(other);
            outer++;

            if (outer > 20) {
                return;
            }

            let doubled = effect(() => {
                inner++;

                return read(s) * 2;
            });

            seen.push(read(doubled));
        });

        await Promise.resolve();
        await Promise.resolve();

        expect(seen).toEqual([2]);
        expect(outer).toBe(1);
        expect(inner).toBe(1);

        write(s, 2);
        await waitFor(() => seen.length === 2, 'the parent re-runs');

        expect(seen).toEqual([2, 4]);
    });
});
