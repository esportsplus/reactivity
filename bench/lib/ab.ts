// A/B runner for two builds of this package, each case measured in its own interleaved process:
//
//     node bench/lib/ab.ts <build-a> <build-b> [filter] [rounds]
//
// Every round spawns one process per build (order alternates), each process warms a case up and takes SAMPLES
// timed batches. A build's figure is the median of its per-round medians; the spread is the min/max of those.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';


type Case = {
    name: string;
    setup: (lib: Lib) => VoidFunction;
};

// The build under test is only known at run time
// oxlint-disable-next-line typescript/no-explicit-any
type Lib = any;

type Result = Record<string, number>;


const SAMPLE_MS = 20;

const SAMPLES = 15;

const WARMUP_MS = 250;


let cases: Case[] = [
        {
            name: 'system: create signal + computed',
            setup: ({ computed, read, signal }) => () => {
                let s = signal(0);

                computed(() => read(s));
            }
        },
        {
            name: 'system: create + dispose effect (1 signal)',
            setup: ({ dispose, effect, read, signal }) => {
                let s = signal(0);

                return () => {
                    dispose(effect(() => read(s)));
                };
            }
        },
        {
            name: 'system: create + dispose effect with apply',
            setup: ({ dispose, effect, read, signal }) => {
                let s = signal(0),
                    _sink = 0;

                return () => {
                    dispose(effect(() => read(s), (v: number) => { _sink += v; }));
                };
            }
        },
        {
            name: 'system: effect with apply re-run (write + flush)',
            setup: ({ effect, flush, read, signal, write }) => {
                let i = 0,
                    s = signal(0),
                    _sink = 0;

                effect(() => read(s), (v: number) => { _sink += v; });

                return () => {
                    write(s, ++i);
                    flush();
                };
            }
        },
        {
            name: 'system: effect re-run (write + flush)',
            setup: ({ effect, flush, read, signal, write }) => {
                let i = 0,
                    s = signal(0);

                effect(() => read(s));

                return () => {
                    write(s, ++i);
                    flush();
                };
            }
        },
        {
            name: 'system: effect reading 10 clean computeds (create + dispose)',
            setup: ({ computed, dispose, effect, read, signal }) => {
                let computeds: unknown[] = [],
                    s = signal(1);

                for (let i = 0; i < 10; i++) {
                    computeds.push(computed(() => read(s) + i));
                }

                return () => {
                    dispose(effect(() => {
                        let sum = 0;

                        for (let i = 0; i < 10; i++) {
                            sum += read(computeds[i]);
                        }

                        return sum;
                    }));
                };
            }
        },
        {
            name: 'system: effect reading 10 clean computeds, re-run (write + flush)',
            setup: ({ computed, effect, flush, read, signal, write }) => {
                let computeds: unknown[] = [],
                    i = 0,
                    s = signal(1),
                    t = signal(0);

                for (let j = 0; j < 10; j++) {
                    computeds.push(computed(() => read(s) + j));
                }

                effect(() => {
                    let sum = read(t);

                    for (let j = 0; j < 10; j++) {
                        sum += read(computeds[j]);
                    }

                    return sum;
                });

                return () => {
                    write(t, ++i);
                    flush();
                };
            }
        },
        {
            name: 'system: chain depth 20 -> effect (write + flush)',
            setup: ({ computed, effect, flush, read, signal, write }) => {
                let i = 0,
                    s = signal(0),
                    last = s;

                for (let j = 0; j < 20; j++) {
                    let prev = last;

                    last = computed(() => read(prev) + 1);
                }

                effect(() => read(last));

                return () => {
                    write(s, ++i);
                    flush();
                };
            }
        },
        {
            name: 'system: fan-out 1 signal -> 100 effects (write + flush)',
            setup: ({ effect, flush, read, signal, write }) => {
                let i = 0,
                    s = signal(0);

                for (let j = 0; j < 100; j++) {
                    effect(() => read(s));
                }

                return () => {
                    write(s, ++i);
                    flush();
                };
            }
        },
        {
            name: 'system: diamond x50 (write + flush)',
            setup: ({ computed, effect, flush, read, signal, write }) => {
                let i = 0,
                    s = signal(0);

                for (let j = 0; j < 50; j++) {
                    let a = computed(() => read(s) + 1),
                        b = computed(() => read(s) * 2),
                        c = computed(() => read(a) + read(b));

                    effect(() => read(c));
                }

                return () => {
                    write(s, ++i);
                    flush();
                };
            }
        },
        {
            name: 'system: build + dispose graph (root, 100 computeds, 100 effects)',
            setup: ({ computed, effect, read, root, signal }) => {
                let s = signal(0);

                return () => {
                    let stop!: VoidFunction;

                    root((dispose: VoidFunction) => {
                        stop = dispose;

                        for (let j = 0; j < 100; j++) {
                            let c = computed(() => read(s) + j);

                            effect(() => read(c));
                        }
                    });

                    stop();
                };
            }
        },
        {
            name: 'system: effect with onCleanup re-run (write + flush)',
            setup: ({ effect, flush, onCleanup, read, signal, write }) => {
                let i = 0,
                    s = signal(0),
                    _sink = 0;

                effect(() => {
                    read(s);
                    onCleanup(() => { _sink++; });
                });

                return () => {
                    write(s, ++i);
                    flush();
                };
            }
        },
        {
            name: 'object: reactive({ 3 values, 1 computed }) + dispose',
            setup: ({ reactive }) => () => {
                let o = reactive({ a: 1, b: 2, c: 'x', d: () => 1 });

                o.dispose();
            }
        },
        {
            name: 'array: $set (no listeners)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]),
                    i = 0;

                return () => {
                    arr.$set(i & 7, ++i);
                };
            }
        },
        {
            name: 'array: $set (1 set listener)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]),
                    i = 0,
                    _sink = 0;

                arr.on('set', (e: { index: number }) => { _sink += e.index; });

                return () => {
                    arr.$set(i & 7, ++i);
                };
            }
        },
        {
            name: 'array: $set (batch listener, flush every 8)',
            setup: ({ flush, ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]),
                    i = 0,
                    _sink = 0;

                arr.on('batch', (ops: unknown[]) => { _sink += ops.length; });

                return () => {
                    arr.$set(i & 7, ++i);

                    if ((i & 7) === 0) {
                        flush();
                    }
                };
            }
        },
        {
            name: 'array: push 1 + pop (no listeners)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]);

                return () => {
                    arr.push(1);
                    arr.pop();
                };
            }
        },
        {
            name: 'array: push 1 + pop (push + pop listeners)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]),
                    _sink = 0;

                arr.on('pop', () => { _sink++; });
                arr.on('push', () => { _sink++; });

                return () => {
                    arr.push(1);
                    arr.pop();
                };
            }
        },
        {
            name: 'array: unshift 1 + shift (8 items, no listeners)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]);

                return () => {
                    arr.unshift(1);
                    arr.shift();
                };
            }
        },
        {
            name: 'array: unshift 1 + shift (100 items, no listeners)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(i);
                }

                let arr = new ReactiveArray(items);

                return () => {
                    arr.unshift(1);
                    arr.shift();
                };
            }
        },
        {
            name: 'array: splice insert 1 + remove 1 (100 items, no listeners)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(i);
                }

                let arr = new ReactiveArray(items);

                return () => {
                    arr.splice(10, 0, 1);
                    arr.splice(10, 1);
                };
            }
        },
        {
            name: 'array: reverse 100 items (no listeners)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(i);
                }

                let arr = new ReactiveArray(items);

                return () => {
                    arr.reverse();
                };
            }
        },
        {
            name: 'array: sort 100 items (no listeners)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push((i * 37) % 100);
                }

                let arr = new ReactiveArray(items),
                    flip = 1;

                return () => {
                    flip = -flip;
                    arr.sort((a: number, b: number) => (a - b) * flip);
                };
            }
        },
        {
            name: 'array: sort 1000 distinct objects (sort listener)',
            setup: ({ ReactiveArray }) => {
                let items: unknown[] = [];

                for (let i = 0; i < 1000; i++) {
                    items.push({ id: (i * 37) % 1000 });
                }

                let arr = new ReactiveArray(items),
                    flip = 1,
                    _sink = 0;

                arr.on('sort', (e: { order: number[] }) => { _sink += e.order.length; });

                return () => {
                    flip = -flip;
                    arr.sort((a: { id: number }, b: { id: number }) => (a.id - b.id) * flip);
                };
            }
        },
        {
            name: 'array: sort 1000 numbers, 10 distinct (sort listener)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 1000; i++) {
                    items.push((i * 37) % 10);
                }

                let arr = new ReactiveArray(items),
                    flip = 1,
                    _sink = 0;

                arr.on('sort', (e: { order: number[] }) => { _sink += e.order.length; });

                return () => {
                    flip = -flip;
                    arr.sort((a: number, b: number) => (a - b) * flip);
                };
            }
        },
        {
            name: 'array: concat 100 items onto empty (no listeners)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(i);
                }

                return () => {
                    new ReactiveArray().concat(items);
                };
            }
        },
        {
            name: 'array: splice replace 1 (8 items, no listeners)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]),
                    i = 0;

                return () => {
                    arr.splice(3, 1, ++i);
                };
            }
        },
        {
            name: 'array: create 100 + clear',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(i);
                }

                return () => {
                    new ReactiveArray(items).clear();
                };
            }
        },
        {
            name: 'array: create 100 reactive objects + clear',
            setup: ({ ReactiveArray, ReactiveObject }) => {
                let items: unknown[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(new ReactiveObject(null));
                }

                return () => {
                    new ReactiveArray(items).clear();
                };
            }
        },
        {
            name: 'array: create 100 plain objects + clear',
            setup: ({ ReactiveArray }) => {
                let items: unknown[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push({ id: i });
                }

                return () => {
                    new ReactiveArray(items).clear();
                };
            }
        },
        {
            name: 'array: create 100 (baseline for clear)',
            setup: ({ ReactiveArray }) => {
                let items: number[] = [];

                for (let i = 0; i < 100; i++) {
                    items.push(i);
                }

                return () => {
                    new ReactiveArray(items);
                };
            }
        },
        {
            name: 'array: reverse 8 items (no listeners)',
            setup: ({ ReactiveArray }) => {
                let arr = new ReactiveArray([0, 1, 2, 3, 4, 5, 6, 7]);

                return () => {
                    arr.reverse();
                };
            }
        },
        ...sorts()
    ];


function drain(): Promise<void> {
    return new Promise((r) => setTimeout(r, 0));
}

function median(values: number[]): number {
    let sorted = values.toSorted((a, b) => a - b),
        mid = sorted.length >> 1;

    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// sort() at 10, 100 and 1000 items of each kind, with no listener, a sort listener and a batch listener; the
// comparator flips every call, so each sort reorders the whole array
function sorts(): Case[] {
    let kinds = {
            // n / 10 distinct values, 3 at 10 items
            'numbers with duplicates': {
                compare: (a: number, b: number) => a - b,
                item: (i: number, n: number) => (i * 37) % Math.max(n / 10, 3)
            },
            'objects': {
                compare: (a: { id: number }, b: { id: number }) => a.id - b.id,
                item: (i: number, n: number) => ({ id: (i * 37) % n })
            }
        },
        result: Case[] = [];

    for (let n of [10, 100, 1000]) {
        for (let kind in kinds) {
            let { compare, item } = kinds[kind as keyof typeof kinds];

            for (let listener of ['no listeners', 'sort listener', 'batch listener']) {
                result.push({
                    name: `array: sort ${n} ${kind} (${listener})`,
                    setup: ({ flush, ReactiveArray }) => {
                        let items: unknown[] = [];

                        for (let i = 0; i < n; i++) {
                            items.push(item(i, n));
                        }

                        let arr = new ReactiveArray(items),
                            flip = 1,
                            _sink = 0;

                        if (listener === 'sort listener') {
                            arr.on('sort', (e: { order: number[] }) => { _sink += e.order.length; });
                        }
                        else if (listener === 'batch listener') {
                            arr.on('batch', (ops: unknown[]) => { _sink += ops.length; });
                        }

                        return () => {
                            flip = -flip;
                            arr.sort((a: never, b: never) => compare(a, b) * flip);

                            if (listener === 'batch listener') {
                                flush();
                            }
                        };
                    }
                });
            }
        }
    }

    return result;
}

function time(fn: VoidFunction, iterations: number): number {
    let start = process.hrtime.bigint();

    for (let i = 0; i < iterations; i++) {
        fn();
    }

    return Number(process.hrtime.bigint() - start);
}

async function child(directory: string, filter: string) {
    let lib: Lib = await import(pathToFileURL(resolve(directory, 'index.js')).href),
        result: Result = {};

    for (let i = 0, n = cases.length; i < n; i++) {
        let { name, setup } = cases[i];

        if (!name.includes(filter)) {
            continue;
        }

        let fn = setup(lib),
            iterations = 1,
            samples: number[] = [],
            warm = performance.now();

        // Every batch is followed by a macrotask, so the stabilize microtasks a write queues are drained
        // rather than piling up across samples
        while (performance.now() - warm < WARMUP_MS) {
            time(fn, 1000);
            await drain();
        }

        while (time(fn, iterations) < SAMPLE_MS * 1e6) {
            iterations *= 2;
            await drain();
        }

        for (let j = 0; j < SAMPLES; j++) {
            await drain();
            samples.push(time(fn, iterations) / iterations);
        }

        result[name] = median(samples);

        await drain();
    }

    process.stdout.write(JSON.stringify(result));
}

function parent(a: string, b: string, filter: string, rounds: number) {
    let results: Record<string, { a: number[]; b: number[] }> = {};

    for (let round = 0; round < rounds; round++) {
        let order = round % 2 ? [b, a] : [a, b];

        for (let i = 0; i < 2; i++) {
            let run = spawnSync(process.execPath, [import.meta.filename, '--child', order[i], filter], { encoding: 'utf8' });

            if (run.status !== 0) {
                throw new Error(`ab: ${order[i]} failed\n${run.stderr}`);
            }

            let result = JSON.parse(run.stdout) as Result;

            for (let name in result) {
                (results[name] ??= { a: [], b: [] })[(round + i) % 2 ? 'b' : 'a'].push(result[name]);
            }
        }
    }

    let fmt = (values: number[]) => `${median(values).toFixed(1)} [${Math.min(...values).toFixed(1)}-${Math.max(...values).toFixed(1)}]`;

    console.log(`node ${process.version}, ${rounds} rounds x ${SAMPLES} samples, ns/op median [min-max of round medians]`);
    console.log(`A = ${a}\nB = ${b}\n`);

    for (let name in results) {
        let r = results[name],
            delta = (median(r.b) / median(r.a) - 1) * 100;

        console.log(`${name}\n    A ${fmt(r.a)}    B ${fmt(r.b)}    ${delta > 0 ? '+' : ''}${delta.toFixed(1)}%`);
    }
}


if (process.argv[2] === '--child') {
    await child(process.argv[3], process.argv[4] ?? '');
}
else {
    parent(process.argv[2], process.argv[3], process.argv[4] ?? '', Number(process.argv[5] ?? 5));
}
