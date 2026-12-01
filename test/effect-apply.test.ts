import { describe, expect, it } from 'vitest';
import { computed, dispose, effect, flush, onCleanup, owner, read, root, signal, write } from '~/system';
import { captureUncaught } from './lib/uncaught';


describe('effect apply phase ownership', () => {
    it('apply is owned by its effect', () => {
        let owners: unknown[] = [],
            s = signal(0),
            stop = effect(() => read(s), () => { owners.push(owner()); });

        write(s, 1);
        flush();

        expect(owners).toEqual([stop, stop]);

        dispose(stop);
    });

    it('what apply creates is disposed by the next run and by dispose', () => {
        let log: string[] = [],
            s = signal(0),
            stop = effect(
                () => read(s),
                (value) => {
                    effect(() => {
                        onCleanup(() => log.push(`inner ${value}`));
                    });
                    onCleanup(() => log.push(`cleanup ${value}`));
                }
            );

        flush();

        expect(log).toEqual([]);

        write(s, 1);
        flush();

        expect(log).toEqual(['inner 0', 'cleanup 0']);

        dispose(stop);

        expect(log.slice(2).toSorted()).toEqual(['cleanup 1', 'inner 1']);
    });

    it('apply does not subscribe the effect, or an enclosing computed, to what it reads', () => {
        let runs = 0,
            s = signal(0),
            t = signal(0),
            derived = computed(() => read(t) * 2),
            stop = effect(
                () => {
                    runs++;
                    return read(s);
                },
                () => {
                    read(t);
                    read(derived);
                }
            );

        write(t, 1);
        flush();

        expect(runs).toBe(1);

        write(s, 1);
        flush();

        expect(runs).toBe(2);

        dispose(stop);
    });

    it('tracking resumes after apply: a later effect in the same owner still tracks', () => {
        let seen: number[] = [],
            s = signal(0),
            t = signal(10),
            stop = root((dispose) => {
                effect(() => read(s), () => {});
                effect(() => { seen.push(read(t)); });

                return dispose;
            });

        write(t, 11);
        flush();

        expect(seen).toEqual([10, 11]);

        stop();
    });

    it('a throwing apply surfaces the error and leaves tracking and ownership intact', async () => {
        let outer: unknown[] = [],
            s = signal(0),
            stop!: ReturnType<typeof effect>,
            errors = await captureUncaught(() => {
                stop = effect(
                    () => read(s),
                    (value) => {
                        if (value === 1) {
                            throw new Error('apply failed');
                        }
                    }
                );

                outer.push(owner());
                write(s, 1);
                flush();
                outer.push(owner());
            });

        expect(errors).toHaveLength(1);
        expect((errors[0] as Error).message).toBe('apply failed');
        expect(outer).toEqual([null, null]);

        let applied: unknown[] = [],
            owners: unknown[] = [],
            other = effect(() => read(s), (value, prev) => {
                applied.push([value, prev]);
                owners.push(owner());
            });

        write(s, 2);
        flush();

        expect(applied).toEqual([[1, undefined], [2, 1]]);
        expect(owners).toEqual([other, other]);

        dispose(other);
        dispose(stop);
    });

    it('prev is the last value fn returned, even after a run whose apply threw', async () => {
        let prevs: unknown[] = [],
            s = signal(0),
            stop!: ReturnType<typeof effect>;

        await captureUncaught(() => {
            stop = effect(
                () => read(s),
                (value, prev) => {
                    prevs.push(prev);

                    if (value === 1) {
                        throw new Error('apply failed');
                    }
                }
            );

            write(s, 1);
            flush();
            write(s, 2);
            flush();
        });

        expect(prevs).toEqual([undefined, 0, 0]);

        dispose(stop);
    });
});
