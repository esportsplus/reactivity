import { describe, expect, it } from 'vitest';
import { batch, computed, dispose, effect, flush, onCleanup, peek, read, root, signal, write } from '~/system';


describe('scheduler', () => {
    it('reads the latest value of every computed written and read in one batch', () => {
        let computeds: ReturnType<typeof computed<number>>[] = [],
            runs = 0,
            seen: number[] = [],
            signals: ReturnType<typeof signal<number>>[] = [];

        root(() => {
            for (let i = 0; i < 50; i++) {
                let s = signal(i),
                    a = computed(() => read(s) * 2),
                    b = computed(() => read(a) + 1);

                computeds.push(b as typeof computeds[number]);
                signals.push(s);
                effect(() => {
                    read(b);
                    runs++;
                });
            }
        });

        runs = 0;

        batch(() => {
            for (let i = 0; i < 50; i++) {
                write(signals[i], 100 + i);
                seen.push(peek(computeds[i]));
                // Written again after its first mark was cleared by the read
                write(signals[i], 200 + i);
                seen.push(peek(computeds[i]));
            }
        });
        flush();

        expect(seen).toEqual(Array.from({ length: 100 }, (_, i) => (i % 2 ? 200 : 100) * 2 + (i >> 1) * 2 + 1));
        expect(runs).toBe(50);
    });

    it('runs a write by the highest effect in a pass of its own, lowest reader first', () => {
        let a = signal(0),
            log: string[] = [],
            t = signal(0);

        root(() => {
            let one = computed(() => read(t) + 1),
                two = computed(() => read(one) + 1);

            effect(() => {
                log.push(`low ${read(a)}`);
            });
            effect(() => {
                read(two);
                log.push(`high ${read(a)}`);
            });
            effect(() => {
                let v = read(two);

                if (v > 2) {
                    write(a, v);
                }
            });
        });

        log.length = 0;
        write(t, 1);
        flush();

        expect(log).toEqual(['high 0', 'low 3', 'high 3']);
    });

    it('keeps the height of an effect that creates and reads computeds on every run', () => {
        let heap: number[] = [],
            t = signal(0),
            total = 0;

        root(() => {
            let node = effect(() => {
                    let v = read(t);

                    total = 0;

                    for (let i = 0; i < 10; i++) {
                        total += read(computed(() => read(t) + i));
                    }

                    return v;
                });

            for (let i = 1; i <= 100; i++) {
                write(t, i);
                flush();
                heap.push(node.height);
                expect(total).toBe(i * 10 + 45);
            }
        });

        expect(new Set(heap).size).toBe(1);
    });

    it('keeps a lowered effect above the computeds it does not own', () => {
        let bad = 0,
            cleaned = 0,
            s = signal(1);

        root(() => {
            let a = computed(() => read(s) + 1),
                b = computed(() => read(a) + 1),
                node = effect(() => {
                    let v = read(b),
                        own = read(computed(() => read(b) * 2));

                    onCleanup(() => cleaned++);

                    if (v !== s.value + 2 || own !== v * 2) {
                        bad++;
                    }
                });

            for (let i = 2; i < 20; i++) {
                write(s, i);
                flush();
                expect(node.height).toBeGreaterThan(b.height);
            }

            dispose(node);
        });

        expect(bad).toBe(0);
        expect(cleaned).toBe(19);
    });

    it('keeps the height of a computed whose own children alone trigger it', () => {
        let c!: ReturnType<typeof computed<number>>,
            heights = new Set<number>(),
            s = signal(0),
            seen = 0;

        root(() => {
            c = computed(() => read(computed(() => read(s) + 1)) + read(computed(() => read(s) + 2))) as typeof c;
            effect(() => {
                seen = read(c);
            });
        });

        for (let i = 1; i < 50; i++) {
            write(s, i);
            flush();
            heights.add(c.height);
            expect(seen).toBe(i * 2 + 3);
        }

        expect(heights.size).toBe(1);
    });
});
