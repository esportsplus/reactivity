import {
    PACKAGE_NAME,
    SIGNAL,
    STABILIZER_DEFERRED, STABILIZER_IDLE, STABILIZER_RESCHEDULE, STABILIZER_RUNNING, STABILIZER_SCHEDULED,
    STATE_CHECK, STATE_COMPUTED, STATE_DIRTY, STATE_DISPOSED, STATE_EFFECT, STATE_ERROR, STATE_IN_HEAP, STATE_NOTIFY_MASK, STATE_PAUSED, STATE_RECOMPUTING, STATE_STALE
} from './constants';
import { Computed, ComputedResult, Link, SelectorSignal, Settled, Signal } from './types';
import { isObject, isPromise } from '@esportsplus/utilities';


// Shared free-listed stack node for the iterative notify()/update()/dispose() walks: `link` carries
// a notify sibling-continuation or an update dep-cursor; `computed` carries an update/dispose node.
type Walk = {
    computed: Computed<unknown> | null;
    link: Link | null;
    prev: Walk | null;
};

// Async wrapper -> the factory computed it settles, so invalidate() can redirect a refetch to it
let asyncFactory = new WeakMap<Computed<unknown>, Computed<unknown>>(),
    depth = 0,
    disposeHead: Walk | null = null,
    draining = false,
    // Queued nodes the last heap walk of pull() has not marked, tracked only once 'walked'
    fresh: (Computed<unknown> | null)[] = [],
    fresh_n = 0,
    // oxlint-disable-next-line unicorn/no-new-array -- preallocated heap; slots are filled by height
    heap = new Array<Computed<unknown> | undefined>(64),
    heap_i = 0,
    // No queued node is lower, so a pass skips the empty buckets under it
    heap_low = Infinity,
    heap_n = 0,
    // The heights queued behind the running pass: all the next one has to visit
    heap_nextHigh = 0,
    heap_nextLow = Infinity,
    linkPoolHead: Link | null = null,
    microtask = queueMicrotask,
    notified = false,
    observer: Computed<unknown> | null = null,
    pendingHead: Signal<unknown> | null = null,
    pulled: Computed<unknown> | null = null,
    puller: Computed<unknown> | null = null,
    scope: Computed<unknown> | null = null,
    stabilizer = STABILIZER_IDLE,
    version = 0,
    walkPoolHead: Walk | null = null,
    // pull() has walked the heap since it was last empty: from then on 'fresh' holds what the next walk has to mark
    walked = false,
    writes = 0;


function noop() {
}

function walkPop(walk: Walk): Walk | null {
    let prev = walk.prev;

    walk.computed = null;
    walk.link = null;
    walk.prev = walkPoolHead;
    walkPoolHead = walk;

    return prev;
}

function walkPush(computed: Computed<unknown> | null, link: Link | null, prev: Walk | null): Walk {
    let walk = walkPoolHead;

    if (walk !== null) {
        walkPoolHead = walk.prev;
        walk.computed = computed;
        walk.link = link;
        walk.prev = prev;

        return walk;
    }

    return { computed, link, prev };
}


// Owned children merge with the user cleanups by ownerSlot, so both run in registration order. Each
// child is taken from the live list head and disowned before its dispose, so a cleanup that disposes
// a later sibling just shortens the list.
function cleanup<T>(computed: Computed<T>): void {
    let child = computed.owned,
        value = computed.cleanup;

    computed.cleanup = null;

    if (child === null && typeof value === 'function') {
        value();
        return;
    }

    let errors: unknown[] | null = null,
        n = value === null ? 0 : typeof value === 'function' ? 1 : value.length;

    for (let i = 0; i <= n; i++) {
        while ((child = computed.owned) !== null && (i === n || child.ownerSlot <= i)) {
            disown(child);

            try {
                dispose(child);
            }
            catch (e) {
                (errors ??= []).push(e);
            }
        }

        if (i < n) {
            try {
                (typeof value === 'function' ? value : value![i])();
            }
            catch (e) {
                (errors ??= []).push(e);
            }
        }
    }

    if (errors !== null) {
        throw errors.length === 1 ? errors[0] : new AggregateError(errors, `${PACKAGE_NAME}: cleanup produced multiple errors`);
    }
}

function deleteFromHeap<T>(computed: Computed<T>) {
    let state = computed.state;

    if (!(state & STATE_IN_HEAP)) {
        return;
    }

    computed.state = state & ~STATE_IN_HEAP;

    let height = computed.height;

    if (computed.prevHeap === computed) {
        heap[height] = undefined;
    }
    else {
        let next = computed.nextHeap,
            dhh = heap[height]!,
            end = next ?? dhh;

        if (computed === dhh) {
            heap[height] = next;
        }
        else {
            computed.prevHeap.nextHeap = next;
        }

        end.prevHeap = computed.prevHeap;
    }

    computed.nextHeap = undefined;
    computed.prevHeap = computed;
}

// O(1) removal from the owner's owned list; the head's prevOwned is the tail, as in the heap buckets
function disown(child: Computed<unknown>) {
    let next = child.nextOwned,
        owner = child.owner!,
        prev = child.prevOwned!;

    if (owner.owned === child) {
        owner.owned = next;

        if (next !== null) {
            next.prevOwned = prev;
        }
    }
    else {
        prev.nextOwned = next;
        (next ?? owner.owned!).prevOwned = prev;
    }

    child.nextOwned = child.owner = child.prevOwned = null;
}

// N writes to one signal queue it once, so each subscriber is heap-inserted once. A self-linked
// nextPending marks the tail.
function drainPending() {
    let node = pendingHead;

    pendingHead = null;

    while (node !== null) {
        let next = node.nextPending === node ? null : node.nextPending;

        node.nextPending = null;

        for (let link: Link | null = node.subs; link; link = link.nextSub) {
            insertIntoHeap(link.sub);
        }

        node = next;
    }
}

function insertIntoHeap<T>(computed: Computed<T>) {
    let state = computed.state;

    if (state & STATE_IN_HEAP) {
        return;
    }

    computed.state = state | STATE_IN_HEAP;

    if (walked) {
        fresh[fresh_n++] = computed as Computed<unknown>;
    }

    let height = computed.height,
        heapAtHeight = heap[height];

    if (heapAtHeight === undefined) {
        heap[height] = computed;
    }
    else {
        let tail = heapAtHeight.prevHeap;

        tail.nextHeap = computed;
        computed.prevHeap = tail;
        heapAtHeight.prevHeap = computed;
    }

    if (height < heap_low) {
        heap_low = height;
    }

    if (height > heap_n) {
        heap_n = height;

        // Simple auto adjust to avoid manual management within apps.
        if (height >= heap.length) {
            heap.length = Math.max(height + 1, Math.ceil(heap.length * 2));
        }
    }
    // heap_i is only non-zero inside a pass: a bucket it already scanned needs another pass
    else if (height < heap_i) {
        stabilizer = STABILIZER_RESCHEDULE;

        if (height > heap_nextHigh) {
            heap_nextHigh = height;
        }

        if (height < heap_nextLow) {
            heap_nextLow = height;
        }
    }
}

// Marks every queued node dirty and what depends on it for checking. A node stays marked while it is queued, so a walk
// after the first visits only what was queued, or lost its mark, since the one before: a run of writes each followed
// by a read costs what it queues, not the whole heap every time.
function mark() {
    notified = true;

    if (walked) {
        for (let i = 0; i < fresh_n; i++) {
            let computed = fresh[i]!;

            fresh[i] = null;

            if (computed.state & STATE_IN_HEAP) {
                notify(computed, STATE_DIRTY);
            }
        }

        fresh_n = 0;

        return;
    }

    walked = true;

    for (let i = heap_low; i <= heap_n; i++) {
        for (let computed = heap[i]; computed !== undefined; computed = computed.nextHeap) {
            notify(computed, STATE_DIRTY);
        }
    }
}

// https://github.com/stackblitz/alien-signals/blob/v2.0.3/src/system.ts#L52
function link<T>(dep: Signal<T> | Computed<T>, sub: Computed<T>) {
    // rv === version proves this dep already linked to the current observer during this run
    if (dep.rv === version) {
        return;
    }

    let prevDep = sub.depsTail;

    if (prevDep && prevDep.dep === dep) {
        dep.rv = version;
        return;
    }

    let nextDep: Link | null = null;

    if (sub.state & STATE_RECOMPUTING) {
        nextDep = prevDep ? prevDep.nextDep : sub.deps;

        if (nextDep && nextDep.dep === dep) {
            dep.rv = version;
            nextDep.version = version;
            sub.depsTail = nextDep;
            return;
        }
    }

    let prevSub = dep.subsTail;

    // https://github.com/stackblitz/alien-signals/commit/54fe1b3947fac5c0aecb73b0b0eaff000806c454
    if (
        prevSub &&
        prevSub.version === version &&
        prevSub.sub === sub
    ) {
        dep.rv = version;
        return;
    }

    dep.rv = version;

    let pooled = linkPoolHead,
        newLink =
            sub.depsTail =
                dep.subsTail = pooled
                    ? (linkPoolHead = pooled.nextDep,
                       pooled.dep = dep,
                       pooled.sub = sub,
                       pooled.nextDep = nextDep,
                       pooled.prevSub = prevSub,
                       pooled.nextSub = null,
                       pooled.version = version,
                       pooled)
                    // oxlint-disable-next-line sort-keys -- creation order fixes the hidden class every link shares
                    : {
                        dep,
                        sub,
                        nextDep,
                        prevSub,
                        nextSub: null,
                        version
                    };

    if (prevDep) {
        prevDep.nextDep = newLink;
    }
    else {
        sub.deps = newLink;
    }

    if (prevSub) {
        prevSub.nextSub = newLink;
    }
    else {
        dep.subs = newLink;
    }
}

// Iterative sub-tree walk over an explicit stack (call-stack recursion overflows on deep graphs).
// Only the ROOT receives newState; every descendant receives STATE_CHECK. A node already CHECK/DIRTY
// prunes the descent (the `< STATE_CHECK` guard).
function notify<T>(computed: Computed<T>, newState: number) {
    let state = computed.state;

    if ((state & STATE_NOTIFY_MASK) >= newState) {
        return;
    }

    computed.state = state | newState;

    let link: Link | null = computed.subs,
        stack: Walk | null = null;

    for (;;) {
        while (link !== null) {
            let sub = link.sub,
                subState = sub.state;

            if ((subState & STATE_NOTIFY_MASK) < STATE_CHECK) {
                sub.state = subState | STATE_CHECK;

                if (sub.subs !== null) {
                    if (link.nextSub !== null) {
                        stack = walkPush(null, link.nextSub, stack);
                    }

                    link = sub.subs;
                    continue;
                }
            }

            link = link.nextSub;
        }

        if (stack === null) {
            break;
        }

        link = stack.link;
        stack = walkPop(stack);
    }
}

// Child owners (a root with a dispose param, a computed/effect created under an owner) link into the
// owner's list instead of registering a dispose closure, so an early dispose unlinks in O(1).
// ownerSlot snapshots how many user cleanups precede the child for cleanup()'s ordering merge.
function own(owner: Computed<unknown>, child: Computed<unknown>) {
    let head = owner.owned,
        value = owner.cleanup;

    child.owner = owner;
    child.ownerSlot = value === null ? 0 : typeof value === 'function' ? 1 : value.length;

    if (head === null) {
        owner.owned = child;
        child.prevOwned = child;
    }
    else {
        let tail = head.prevOwned!;

        tail.nextOwned = child;
        child.prevOwned = tail;
        head.prevOwned = child;
    }
}

// Shared by read()'s tracked pull and peek()'s untracked pull. observer is nulled around update()
// so a recompute triggered here tracks into the node's own scope, never the caller's. pulled/puller
// let propagate() skip re-queueing the caller: it receives the fresh value when this returns.
function pull<T>(node: Computed<T>): void {
    if (!notified) {
        mark();
    }

    // Validated since the last write: update() would only clear the notify bits
    if (node.gv === writes) {
        unmark(node as Computed<unknown>);
        return;
    }

    let o = observer;

    // Cleared rather than restored: an outer pull then merely fails to skip, which is only a re-run
    observer = null;
    pulled = node as Computed<unknown>;
    puller = o;
    update(node);
    observer = o;
    pulled = null;
    puller = null;
}

function propagate<T>(computed: Computed<T>) {
    let c = computed.subs;

    if (c === null) {
        return;
    }

    let skip = (computed as Computed<unknown>) === pulled ? puller : null;

    for (; c; c = c.nextSub) {
        let s = c.sub,
            state = s.state;

        if (s === skip) {
            continue;
        }

        if (state & STATE_CHECK) {
            s.state = state | STATE_DIRTY;
        }

        insertIntoHeap(s);
    }

    schedule();
}

// What the last run created is disposed, so the height reading it took is given back: the next run creates its nodes
// above this one, and kept, every run that creates and reads a node would climb past the one before without end. A
// pass standing higher returns to the lowered node, whose new nodes queue right above it.
function lower(computed: Computed<unknown>) {
    let height = 0,
        owner = computed.owner;

    // As at its creation: above the computed or effect that owns it, at the bottom within a root
    if (owner !== null && owner.fn !== noop) {
        height = owner.height + 1;
    }

    for (let link = computed.deps; link !== null; link = link.nextDep) {
        let dep = link.dep as Computed<unknown>;

        if ((dep.state & (STATE_COMPUTED | STATE_DISPOSED)) === STATE_COMPUTED && dep.height >= height) {
            height = dep.height + 1;
        }
    }

    if (height < computed.height) {
        computed.height = height;

        if (height < heap_i) {
            heap_i = height;
        }
    }
}

function recompute<T>(computed: Computed<T>) {
    // One test on the common path: a node neither queued nor paused goes straight to its run
    if (computed.state & (STATE_IN_HEAP | STATE_PAUSED)) {
        if (computed.state & STATE_IN_HEAP) {
            deleteFromHeap(computed);
        }

        if (computed.state & STATE_PAUSED) {
            computed.state |= STATE_STALE;
            return;
        }
    }

    if (computed.cleanup !== null || computed.owned !== null) {
        let owned = computed.owned !== null;

        // A failing PREVIOUS generation's teardown must not poison this recompute or the stabilize pass
        try {
            cleanup(computed);
        }
        catch (e) {
            microtask(() => {
                throw e;
            });
        }

        if (owned) {
            lower(computed as Computed<unknown>);
        }
    }

    let err: unknown,
        flags = computed.state & STATE_EFFECT,
        hadError = computed.state & STATE_ERROR,
        o = observer,
        ok = true,
        value,
        w = writes;

    observer = computed;
    computed.depsTail = null;
    computed.state = STATE_COMPUTED | STATE_RECOMPUTING | flags;

    depth++;
    version++;

    try {
        value = computed.fn(onCleanup);
    }
    catch (e) {
        ok = false;
        err = e;
    }

    depth--;
    // Fresh version so rv/link stamps from this run (incl. nested creations) go stale — false negatives only
    version++;
    observer = o;
    // fn may have re-queued this node (a tracked read drains pending writes), so heap membership survives
    computed.state = STATE_COMPUTED | flags | (computed.state & (STATE_IN_HEAP | STATE_PAUSED));

    if (walked && computed.state & STATE_IN_HEAP) {
        fresh[fresh_n++] = computed as Computed<unknown>;
    }

    // Entry snapshot, not current writes: a node whose fn wrote mid-run must stay gv < writes and validate normally
    computed.gv = w;

    let depsTail = computed.depsTail as Link | null,
        remove = depsTail ? depsTail.nextDep : computed.deps;

    if (remove) {
        // A run that paused its own effect read only part of what it depends on: the rest stays linked and the run
        // counts as skipped, so resume() replays it
        if (computed.state & STATE_PAUSED) {
            computed.state |= STATE_STALE;
        }
        else {
            do {
                remove = unlink(remove);
            }
            while (remove);

            if (depsTail) {
                depsTail.nextDep = null;
            }
            else {
                computed.deps = null;
            }
        }
    }

    if (ok) {
        computed.error = null;

        // A value comparator can't compare a missing prior value (and would fault dereferencing
        // undefined), so a recompute whose PREVIOUS value was undefined falls back to === — not
        // only the first run.
        let changed = computed.equals === null || computed.value === undefined
            ? value !== computed.value
            : !computed.equals(computed.value, value);

        computed.value = value as T;

        if (changed || hadError) {
            propagate(computed);
        }
    }
    else {
        computed.error = err;
        computed.state |= STATE_ERROR;

        if (flags) {
            microtask(() => {
                throw err;
            });
        }
        else {
            propagate(computed);
        }
    }

    // A schedule() requested while depth > 0 is parked as DEFERRED and queued once the outermost
    // recompute returns
    if (!depth && stabilizer === STABILIZER_DEFERRED) {
        stabilizer = STABILIZER_SCHEDULED;
        microtask(stabilize);
    }
}

function schedule() {
    if (stabilizer !== STABILIZER_IDLE) {
        return;
    }

    if (depth) {
        stabilizer = STABILIZER_DEFERRED;
    }
    else {
        stabilizer = STABILIZER_SCHEDULED;
        microtask(stabilize);
    }
}

// Buckets are popped from the head so a node queued at the current height mid-pass (a write drained
// by a tracked read) settles in this pass, and the heap stays intact for deleteFromHeap() when a
// recompute pulls a same-height sibling. A write that lands below heap_i flags RESCHEDULE.
function stabilize() {
    let o = observer;

    observer = null;

    do {
        stabilizer = STABILIZER_RUNNING;

        // Drained before the first bucket is picked: what the writes queue can be the lowest
        if (pendingHead !== null) {
            drainPending();
        }

        for (heap_i = heap_low; heap_i <= heap_n; heap_i++) {
            if (pendingHead !== null) {
                drainPending();
            }

            let computed;

            while ((computed = heap[heap_i]) !== undefined) {
                recompute(computed);
            }
        }

        // The pass emptied every bucket it reached, which leaves what was queued behind it. heap_n has to be exact: a
        // write by the highest node queued waits for the next pass, which a pass running on would drain early.
        while (heap_nextHigh > 0 && heap[heap_nextHigh] === undefined) {
            heap_nextHigh = heap_nextHigh > heap_nextLow ? heap_nextHigh - 1 : 0;
        }

        heap_i = 0;
        heap_low = heap_nextLow;
        heap_n = heap_nextHigh;
        heap_nextHigh = 0;
        heap_nextLow = Infinity;
    }
    while (pendingHead !== null || stabilizer === STABILIZER_RESCHEDULE);

    if (walked) {
        while (fresh_n > 0) {
            fresh[--fresh_n] = null;
        }

        walked = false;
    }

    stabilizer = STABILIZER_IDLE;
    observer = o;
}

// A queued node that loses its marks is one the next walk has to visit again
function unmark(computed: Computed<unknown>) {
    let state = computed.state;

    computed.state = state & ~STATE_NOTIFY_MASK;

    if (walked && state & STATE_IN_HEAP) {
        fresh[fresh_n++] = computed;
    }
}

// https://github.com/stackblitz/alien-signals/blob/v2.0.3/src/system.ts#L100
function unlink(link: Link): Link | null {
    let dep = link.dep,
        nextDep = link.nextDep,
        nextSub = link.nextSub,
        prevSub = link.prevSub;

    if (nextSub) {
        nextSub.prevSub = prevSub;
    }
    else {
        dep.subsTail = prevSub;
    }

    if (prevSub) {
        prevSub.nextSub = nextSub;
    }
    else if ((dep.subs = nextSub) === null) {
        if ((dep as Computed<unknown>).state & STATE_COMPUTED) {
            dispose(dep as Computed<unknown>);
        }
        else if ((dep as SelectorSignal<unknown>).parent !== undefined) {
            let parent = (dep as SelectorSignal<unknown>).parent;

            parent.keys!.delete((dep as SelectorSignal<unknown>).key);

            if (parent.keys!.size === 0) {
                parent.keys = null;
            }
        }
    }

    link.dep = link.sub = null as unknown as Computed<unknown>;
    link.nextSub = link.prevSub = null;
    link.nextDep = linkPoolHead;
    linkPoolHead = link;

    return nextDep;
}

// Iterative CHECK-pull over an explicit frame stack (call-stack recursion overflows on deep graphs).
// `w` is the entry snapshot of writes so the gv === writes clean-graph exit stays consistent across
// one pull even if a mid-walk recompute bumps the global. The DIRTY-break stops checking further deps
// once a node is known dirty; the notify mask is cleared on every node left.
function update<T>(root: Computed<T>): void {
    let link: Link | null = null,
        node: Computed<unknown> = root as Computed<unknown>,
        resuming = false,
        stack: Walk | null = null,
        w = writes;

    for (;;) {
        if (!resuming) {
            if (node.gv === w) {
                unmark(node);
            }
            else if (node.state & STATE_CHECK) {
                link = node.deps;
                resuming = true;
            }
            else if (node.state & STATE_DIRTY) {
                recompute(node);
                unmark(node);
            }
            else {
                node.gv = w;
                unmark(node);
            }
        }

        if (resuming) {
            let descended = false;

            while (link !== null && !(node.state & STATE_DIRTY)) {
                if ((link.dep as Computed<unknown>).state & STATE_COMPUTED) {
                    stack = walkPush(node, link.nextDep, stack);
                    node = link.dep as Computed<unknown>;
                    link = null;
                    resuming = false;
                    descended = true;
                    break;
                }

                link = link.nextDep;
            }

            if (descended) {
                continue;
            }

            if (node.state & STATE_DIRTY) {
                recompute(node);
            }
            else {
                node.gv = w;
            }

            unmark(node);
            resuming = false;
        }

        if (stack === null) {
            return;
        }

        node = stack.computed!;
        link = stack.link;
        stack = walkPop(stack);
        resuming = true;
    }
}


// Drives an async factory — a computed whose fn returns a Promise or AsyncIterable — into a settled
// wrapper: the polling effect awaits each dispatch and writes the value/error signals the wrapper
// reads. `id` plus the dirty-gap guard enforce latest-wins across re-dispatches.
function makeAsyncComputed<T>(factory: Computed<Promise<T> | AsyncIterable<T> | T>): Computed<T | undefined> {
    let error = signal<unknown>(undefined),
        node = signal<T | undefined>(undefined),
        pending = signal(false),
        v = 0;

    let stop = effect(() => {
        let id = ++v,
            // A settle is stale once a newer dispatch exists or the factory has a re-run queued. Pending
            // writes are drained first so a write that dirtied the factory but has not been settled yet
            // still counts, whatever the microtask order.
            stale = () => {
                if (pendingHead !== null) {
                    drainPending();
                }

                return id !== v || (factory.state & (STATE_IN_HEAP | STATE_NOTIFY_MASK)) !== 0;
            },
            fail = (e: unknown) => {
                if (!stale()) {
                    write(error, e === undefined ? new Error('reactivity: async computed rejected with undefined') : e);
                    write(pending, false);
                }
            },
            result = read(factory);

        if (isPromise(result)) {
            if (!stale()) {
                write(pending, true);
            }

            (result as Promise<T>).then(
                (value) => {
                    if (!stale()) {
                        write(error, undefined);
                        write(node, value);
                        write(pending, false);
                    }
                },
                fail
            );
        }
        else if (result != null && typeof (result as AsyncIterable<T>)[Symbol.asyncIterator] === 'function') {
            let it = (result as AsyncIterable<T>)[Symbol.asyncIterator]();

            // Disposal leaves no consumer to observe a failing iterator cleanup; left unhandled, the
            // rejection would crash hosts that treat unhandled rejections as fatal (Node's default)
            onCleanup(() => {
                it.return?.().then(undefined, () => {});
            });

            let step = (r: IteratorResult<T>) => {
                if (stale()) {
                    return;
                }

                if (!r.done) {
                    write(error, undefined);
                    write(node, r.value);
                    write(pending, false);
                    it.next().then(step, fail);
                }
                else {
                    write(pending, false);
                }
            };

            if (!stale()) {
                write(pending, true);
            }

            untrack(() => it.next()).then(step, fail);
        }
        else {
            write(error, undefined);
            write(node, result as T);
            write(pending, false);
        }
    });

    let wrapper = makeComputed<T | undefined>(() => {
            let e = read(error);

            if (e !== undefined) {
                throw e;
            }

            return read(node);
        });

    wrapper.pending = pending;

    asyncFactory.set(wrapper as Computed<unknown>, factory as Computed<unknown>);
    wrapper.disposal = () => dispose(stop);

    return wrapper;
}

function makeComputed<T>(fn: Computed<T>['fn'], eager: boolean = false): Computed<T> {
    let self = makeNode(fn);

    if (observer) {
        if (observer.depsTail === null) {
            self.height = observer.height;
            recompute(self);
            link(self, observer);
        }
        else if (eager) {
            // computed() must know fn's return type to pick sync vs async. This probe runs BEFORE
            // link(), so self has no subs yet — recompute's propagate is a no-op and cannot
            // re-run the parent. Deferring here (as effect() still does) would leave the type unknown until it ran.
            self.height = observer.height + 1;
            recompute(self);
            link(self, observer);
        }
        else {
            // Deferred, so not linked: the parent has not read a value, and the creation run setting one later is
            // no change it depends on. Linked, that run would re-run the parent, whose re-run creates another node,
            // looping. A parent that reads the node links through read(), whose pull must then run it: a node
            // that never ran has no notify bits and a write version that can match, so mark it dirty and unversioned.
            self.gv = -1;
            self.height = observer.height + 1;
            self.state |= STATE_DIRTY;
            insertIntoHeap(self);
            schedule();
        }

        own(observer, self as Computed<unknown>);
    }
    else {
        recompute(self);

        if (scope) {
            own(scope, self as Computed<unknown>);
        }
    }

    return self;
}

// Every node, including root()'s cleanup-only scope, is built here so dispose() and onCleanup()
// only ever see one hidden class.
function makeNode<T>(fn: Computed<T>['fn']): Computed<T> {
    let self: Computed<T> = {
            cleanup: null,
            deps: null,
            depsTail: null,
            disposal: null,
            equals: null,
            error: null,
            fn,
            gv: 0,
            height: 0,
            nextHeap: undefined,
            nextOwned: null,
            owned: null,
            owner: null,
            ownerSlot: 0,
            pending: null,
            prevHeap: null as unknown as Computed<unknown>,
            prevOwned: null,
            rv: 0,
            state: STATE_COMPUTED,
            subs: null,
            subsTail: null,
            value: undefined as T,
        };

    self.prevHeap = self;

    return self;
}

// Reuses the same recompute-nesting counter schedule() consults, so writes inside fn defer
// scheduling until fn returns; pair with flush() for a synchronous transaction.
const batch = <T>(fn: () => T): T => {
    depth++;

    try {
        return fn();
    }
    finally {
        depth--;

        if (!depth && stabilizer === STABILIZER_DEFERRED) {
            stabilizer = STABILIZER_SCHEDULED;
            microtask(stabilize);
        }
    }
};

// A fn returning a Promise or AsyncIterable transparently becomes an async computed: the first run is
// the probe, reused as the factory (no duplicate dispatch). A plain fn returns the node directly.
const computed = <T>(fn: Computed<T>['fn'], equals: ((a: Settled<T>, b: Settled<T>) => boolean) | null = null): ComputedResult<T> => {
    // eager probe so self.value carries fn's return even when this is a non-first tracked op — the
    // detection below cannot depend on the deferred branch, which never runs fn synchronously.
    let o = observer,
        self: Computed<unknown> = makeComputed(fn, true),
        value = self.value;

    if (isPromise(value) || (value != null && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function')) {
        // Built in a detached root: makeAsyncComputed's polling effect + wrapper take makeComputed's
        // observer-null path (the proven top-level flow) instead of entangling with the enclosing
        // observer's recompute, which deadlocks the scheduler. The probe is already linked+owned by
        // the parent as the factory; the wrapper (whose disposal stops the polling effect) is owned
        // by that same owner.
        let owner = o || scope;

        self = root(() => makeAsyncComputed(self as Computed<Promise<unknown> | AsyncIterable<unknown>>));

        if (owner !== null) {
            own(owner, self);
        }
    }

    self.equals = equals as ((a: unknown, b: unknown) => boolean) | null;

    return self as unknown as ComputedResult<T>;
};

// Forces a re-derivation without the dummy-signal-dependency hack. writes++ FIRST so a gv-stamped
// node cannot skip the forced re-run via update()'s clean-graph fast path; an async computed's wrapper
// redirects to its factory so the promise re-dispatches (a refetch).
computed.invalidate = <T>(c: Computed<T>): void => {
    let factory = asyncFactory.get(c as Computed<unknown>);

    if (factory) {
        computed.invalidate(factory);
        return;
    }

    writes++;
    c.state |= STATE_DIRTY;
    insertIntoHeap(c);
    schedule();
};

// Teardown runs as an iterative LIFO drain, not recursion: a recursive dispose→unlink→dispose cascade
// overflows the call stack on deep chains. A dispose issued while a drain runs enqueues and returns,
// so the running drain picks it up. Field-nulling keeps the drain exactly-once, so a double dispose
// stays a no-op. Cleanup/disposal errors are collected and rethrown once the drain empties, so a
// throwing cleanup never strands queued nodes; the try/finally still guarantees `draining` resets.
const dispose = <T>(computed: Computed<T>): void => {
    // A dispose issued mid-drain only enqueues; the running drain picks it up, so the first node is
    // processed inline (no worklist node) and the pool is touched only for re-entrant deep cascades.
    if (draining) {
        disposeHead = walkPush(computed as Computed<unknown>, null, disposeHead);
        return;
    }

    draining = true;

    let errors: unknown[] | null = null,
        node: Computed<unknown> = computed as Computed<unknown>;

    try {
        for (;;) {
            deleteFromHeap(node);
            node.state |= STATE_DISPOSED;

            let dep = node.deps;

            while (dep) {
                dep = unlink(dep);
            }

            node.deps = null;

            if (node.owner !== null) {
                disown(node);
            }

            if (node.cleanup !== null || node.owned !== null) {
                try {
                    cleanup(node);
                }
                catch (e) {
                    (errors ??= []).push(e);
                }
            }

            if (node.disposal) {
                let d = node.disposal;

                node.disposal = null;

                try {
                    d();
                }
                catch (e) {
                    (errors ??= []).push(e);
                }
            }

            if (disposeHead === null) {
                break;
            }

            node = disposeHead.computed!;
            disposeHead = walkPop(disposeHead);
        }
    }
    finally {
        draining = false;
    }

    if (errors !== null) {
        throw errors.length === 1 ? errors[0] : new AggregateError(errors, `${PACKAGE_NAME}: dispose produced multiple errors`);
    }
};

const effect = <T>(fn: Computed<T>['fn'], apply?: (value: T, prev: T | undefined) => void) => {
    let prev: T | undefined;

    let c = makeComputed<T | undefined>(
            apply
                ? (o) => {
                    let v = fn(o);

                    untrack(() => apply(v, prev));
                    prev = v;

                    return v;
                }
                : fn
        );

    c.state |= STATE_EFFECT;

    // The creation run precedes the EFFECT tag, so its failure bypasses recompute's rethrow arm.
    if (c.state & STATE_ERROR) {
        let err = c.error;

        microtask(() => {
            throw err;
        });
    }

    return c;
};

// A no-op while a pass is running: re-entering stabilize() would corrupt heap_i.
const flush = (): void => {
    if (stabilizer === STABILIZER_SCHEDULED) {
        stabilize();
    }
};

const isComputed = (value: unknown): value is Computed<unknown> => {
    return isObject(value) && !!((value as unknown as Computed<unknown>).state & STATE_COMPUTED);
};

const isSignal = (value: unknown): value is Signal<unknown> => {
    return isObject(value) && value.type === SIGNAL;
};

const onCleanup = (fn: VoidFunction): typeof fn => {
    let parent = observer || scope;

    if (!parent) {
        return fn;
    }

    let cleanup = parent.cleanup;

    if (!cleanup) {
        parent.cleanup = fn;
    }
    else if (typeof cleanup === 'function') {
        parent.cleanup = [cleanup, fn];
    }
    else {
        cleanup.push(fn);
    }

    return fn;
};

const peek = <T>(node: Signal<T> | Computed<T>): T => {
    if ((node as Computed<T>).state & STATE_COMPUTED) {
        if (pendingHead !== null) {
            drainPending();
        }

        pull(node as Computed<T>);
    }

    if ((node as Computed<T>).state & STATE_ERROR) {
        throw (node as Computed<T>).error;
    }

    return node.value;
};

const read = <T>(node: Signal<T> | Computed<T>): T => {
    if (observer) {
        link(node, observer);

        if ((node as Computed<unknown>).state & STATE_COMPUTED) {
            // A tracked read must see pending writes: drain so the heap and this node's notify
            // bits reflect them before the pull gate below is evaluated
            if (pendingHead !== null) {
                drainPending();
            }

            let height = (node as Computed<T>).height;

            if (height >= observer.height) {
                let queued = observer.state & STATE_IN_HEAP;

                if (queued) deleteFromHeap(observer);
                observer.height = height + 1;
                if (queued) insertIntoHeap(observer);
            }

            if (height >= heap_i || (node as Computed<T>).state & STATE_NOTIFY_MASK) {
                pull(node as Computed<T>);
            }
        }
    }

    if ((node as Computed<T>).state & STATE_ERROR) {
        throw (node as Computed<T>).error;
    }

    return node.value;
};

// The node that owns what is created now: the running computed or effect, else the running root's scope. Walking its
// .owner chain finds every enclosing owner.
const owner = (): Computed<unknown> | null => observer || scope;

// Effects only: a computed must stay derivable on read, which a skipped run would leave stale
const pause = <T>(node: Computed<T>): void => {
    let state = node.state;

    if (state & STATE_DISPOSED) {
        return;
    }

    if (!(state & STATE_EFFECT)) {
        throw new Error(`${PACKAGE_NAME}: pause() expects an effect`);
    }

    node.state = state | STATE_PAUSED;
};

// A run skipped while paused is replayed once through the heap, so it lands in a normal stabilize pass
const resume = <T>(node: Computed<T>): void => {
    let state = node.state;

    if (state & STATE_DISPOSED) {
        return;
    }

    if (!(state & STATE_EFFECT)) {
        throw new Error(`${PACKAGE_NAME}: resume() expects an effect`);
    }

    node.state = state & ~(STATE_PAUSED | STATE_STALE);

    if (state & STATE_STALE) {
        insertIntoHeap(node);
        schedule();
    }
};

// Owned before fn runs (nothing can register on the owner meanwhile, so ownerSlot is unchanged): a
// root disposed inside its own fn then unlinks instead of being parked on the owner as a dead child.
//
// 'parent' replaces whatever is running as the owner, for ownership only: reads in fn stay untracked. With it,
// root(() => ...) runs fn owned by 'parent' (re-entering it after an await) and root(dispose => ...) creates a
// child root of 'parent'. A disposed node cannot own anything: nothing would dispose what it took.
const root = <T>(fn: ((dispose: VoidFunction) => T) | (() => T), parent?: Computed<unknown> | null) => {
    if (parent && parent.state & STATE_DISPOSED) {
        throw new Error(`${PACKAGE_NAME}: root() was given a disposed owner`);
    }

    let o = observer,
        s = scope,
        tracking = fn.length,
        value: T;

    observer = null;

    try {
        if (tracking) {
            let self = makeNode(noop),
                owner = parent === undefined ? o || s : parent;

            if (owner !== null) {
                own(owner, self);
            }

            scope = self;
            value = (fn as (dispose: VoidFunction) => T)(() => dispose(self));
        }
        else {
            scope = parent ?? null;
            value = (fn as () => T)();
        }
    }
    finally {
        observer = o;
        scope = s;
    }

    return value;
};

const signal = <T>(value: T, equals: ((a: T, b: T) => boolean) | null = null): Signal<T> => {
    return {
        equals: equals as ((a: unknown, b: unknown) => boolean) | null,
        key: undefined,
        keys: null,
        nextPending: null,
        parent: undefined,
        rv: 0,
        state: 0,
        subs: null,
        subsTail: null,
        type: SIGNAL,
        value,
    };
};

// SameValueZero (Map) key lookup: NaN matches itself, ±0 collapse — slightly wider than === for those.
// Object keys compare by reference and must be stable. The initial snapshot below uses ===.
signal.selector = <T>(node: Signal<T>, key: T): boolean => {
    if (!observer) {
        return node.value === key;
    }

    let keys = (node.keys ??= new Map<T, SelectorSignal<T>>()),
        entry = keys.get(key);

    if (entry === undefined) {
        keys.set(key, entry = {
            equals: null,
            key,
            keys: null,
            nextPending: null,
            parent: node,
            rv: 0,
            state: 0,
            subs: null,
            subsTail: null,
            type: SIGNAL,
            value: node.value === key
        });
    }

    return read(entry);
};

// Pauses tracking without changing ownership: work created inside fn is owned by the running
// computation (as scope), so its next re-run or dispose tears it down. Outside one this is a plain call.
const untrack = <T>(fn: () => T): T => {
    let o = observer;

    if (o === null) {
        return fn();
    }

    let s = scope;

    observer = null;
    scope = o;

    try {
        return fn();
    }
    finally {
        observer = o;
        scope = s;
    }
};

const write = <T>(signal: Signal<T>, value: T) => {
    let prev = signal.value;

    if (signal.equals === null ? prev === value : signal.equals(prev, value)) {
        return;
    }

    signal.value = value;
    writes++;

    // Per-key fan-out: only the leaving (prev) and entering (value) entries flip — O(2), key-count independent.
    // Runs before the subs === null exit: a parent may carry per-key subscribers yet zero direct subs.
    if (signal.keys !== null) {
        let entry = signal.keys.get(prev);

        if (entry !== undefined) {
            write(entry, false);
        }

        entry = signal.keys.get(value);

        if (entry !== undefined) {
            write(entry, true);
        }
    }

    if (signal.subs === null) {
        return;
    }

    notified = false;

    // O(1) deferred mark: queue the signal (self-link = tail) unless already queued; fan-out defers to drain
    if (signal.nextPending === null) {
        signal.nextPending = pendingHead ?? signal;
        pendingHead = signal;
    }

    schedule();
};


export {
    batch,
    computed,
    dispose,
    effect,
    flush,
    isComputed, isSignal,
    onCleanup, owner,
    pause, peek,
    read, resume, root,
    signal,
    untrack,
    write
};
export type { Computed, Signal };
