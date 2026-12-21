var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
import { Remote, TypertRemoteService, principalOf } from "@deepseek-ai/dsh-typert-protocol";
import { authorizeHealth, createInvocationContext, stableWatchProjectionHash, view, } from "@omagents/core";
const projectJobView = view;
const makeInvocation = createInvocationContext;
import { sanitizeHealthDto } from "./health.js";
import { badJobRequest, boardUnavailable, cancellationFailed, jobNotFound, scopeDenied, } from "./remote-access.js";
/** A single pending wake coalesces bursts without withholding the newest state. */
class WakeSignal {
    pending = false;
    failure;
    closed = false;
    wake;
    notify() {
        if (this.closed)
            return;
        this.pending = true;
        this.resolve();
    }
    fail(error) {
        if (this.closed)
            return;
        this.failure = { error };
        this.resolve();
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.resolve();
    }
    async wait() {
        while (!this.closed && !this.pending && !this.failure) {
            let wake;
            const waiting = new Promise((resolve) => {
                wake = resolve;
            });
            this.wake = wake;
            await waiting;
            if (this.wake === wake)
                this.wake = undefined;
        }
        if (this.failure) {
            const failure = this.failure;
            this.failure = undefined;
            throw failure.error;
        }
        if (this.closed)
            return "closed";
        this.pending = false;
        return "pending";
    }
    resolve() {
        const wake = this.wake;
        this.wake = undefined;
        wake?.();
    }
}
function normalizeScope(scope) {
    if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
        throw badJobRequest("scope", "scope must be an object");
    }
    if (Object.keys(scope).some((key) => key !== "parentSessionId")) {
        throw badJobRequest("scope", "scope accepts only parentSessionId");
    }
    const { parentSessionId } = scope;
    if (parentSessionId !== undefined &&
        (typeof parentSessionId !== "string" || parentSessionId.length === 0)) {
        throw badJobRequest("scope.parentSessionId", "parentSessionId must be a non-empty string");
    }
    return parentSessionId === undefined ? {} : { parentSessionId };
}
function normalizeJobId(jobId) {
    if (typeof jobId !== "string" || jobId.length === 0) {
        throw badJobRequest("jobId", "jobId must be a non-empty string");
    }
    return jobId;
}
/** Authorized Remote face of the active profile's Core Board. */
let OmAgentsRemote = (() => {
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _listJobs_decorators;
    let _cancelJob_decorators;
    let _getHealth_decorators;
    let _watchJobs_decorators;
    return class OmAgentsRemote extends _classSuper {
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            _listJobs_decorators = [Remote];
            _cancelJob_decorators = [Remote];
            _getHealth_decorators = [Remote];
            _watchJobs_decorators = [Remote({ mode: "stream" })];
            __esDecorate(this, null, _listJobs_decorators, { kind: "method", name: "listJobs", static: false, private: false, access: { has: obj => "listJobs" in obj, get: obj => obj.listJobs }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _cancelJob_decorators, { kind: "method", name: "cancelJob", static: false, private: false, access: { has: obj => "cancelJob" in obj, get: obj => obj.cancelJob }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _getHealth_decorators, { kind: "method", name: "getHealth", static: false, private: false, access: { has: obj => "getHealth" in obj, get: obj => obj.getHealth }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _watchJobs_decorators, { kind: "method", name: "watchJobs", static: false, private: false, access: { has: obj => "watchJobs" in obj, get: obj => obj.watchJobs }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        }
        board = __runInitializers(this, _instanceExtraInitializers);
        tracker;
        health;
        authorizeScope;
        profileId;
        authorizeHealthAccess;
        authorizationRecheckMs;
        lifetime = new AbortController();
        connectionEpoch = 0;
        constructor(ctx, options) {
            // Keep the wire namespace distinct from the runtime's ctx.omagents service key.
            super(ctx, "omagentsRemote", { namespace: "omagents" });
            this.board = options.board;
            this.tracker = options.tracker;
            this.health = options.health;
            this.authorizeScope = options.authorizeScope;
            this.profileId = options.profileId ?? options.board.profileId ?? "default";
            this.authorizeHealthAccess = options.authorizeHealthAccess ?? (() => false);
            this.authorizationRecheckMs = options.authorizationRecheckMs ?? 5_000;
            ctx.effect(() => () => this.lifetime.abort(), "omagents Remote watch streams");
        }
        /**
         * A Board that cannot serve this profile has no honest projection: an empty
         * list would claim "no jobs". The Remote surface therefore fails closed while
         * `getHealth` keeps reporting the persistence diagnostic.
         */
        assertBoardAvailable() {
            if (this.board.available === false) {
                throw boardUnavailable(this.health.persistence.diagnostics[0]?.reason ?? "");
            }
        }
        async listJobs(scope) {
            this.assertBoardAvailable();
            const normalized = normalizeScope(scope);
            this.assertAuthorized(normalized, "omagents/listJobs", "session-scope-unauthorized");
            await this.reconcile(normalized);
            // Reconciliation awaits native queries. The authorization decision that
            // admitted this call must still hold afterwards: a revoked explicit scope
            // fails closed instead of returning a successful filtered list.
            if (!this.isScopeStillAuthorized(normalized)) {
                throw scopeDenied("omagents/listJobs", "session-scope-unauthorized");
            }
            return this.readJobs(normalized);
        }
        async cancelJob(jobId) {
            this.assertBoardAvailable();
            const normalized = normalizeJobId(jobId);
            const job = this.board.get(normalized);
            if (!job)
                throw jobNotFound(normalized);
            if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) {
                // An unauthorized job is indistinguishable from an unknown one.
                throw jobNotFound(normalized);
            }
            // Authorize through the Core DTO before any native side effect. The native
            // scope check above and this job-bound check must both hold.
            this.projectJob(job);
            if (job.executionState === "running") {
                try {
                    await this.tracker.cancel(job);
                }
                catch (error) {
                    throw cancellationFailed(job.id, error);
                }
            }
            const current = this.board.get(job.id);
            if (!current)
                throw jobNotFound(normalized);
            // Reauthorize after awaited cancellation before returning a body.
            return this.projectJob(current);
        }
        getHealth() {
            const trustedLocal = principalOf(this.ctx.invocation) === undefined;
            const invocation = this.invocationFor("health");
            if (!authorizeHealth(invocation, {
                hostApproved: trustedLocal || this.authorizeHealthAccess(this.ctx),
            })) {
                throw scopeDenied("omagents/getHealth", "session-scope-unauthorized");
            }
            return sanitizeHealthDto(this.health);
        }
        watchJobs(scope, signal) {
            return {
                [Symbol.asyncIterator]: () => {
                    let close = () => { };
                    const iterator = this.streamJobs(scope, signal, (closeStream) => {
                        close = closeStream;
                    })[Symbol.asyncIterator]();
                    return {
                        next: () => iterator.next(),
                        return: async () => {
                            // AsyncGenerator return() is queued behind a pending next(). Close
                            // first so that next can finish and the queued return can settle.
                            close();
                            return iterator.return(undefined);
                        },
                        throw: async (error) => {
                            close();
                            return iterator.throw(error);
                        },
                    };
                },
            };
        }
        async *streamJobs(scope, signal, registerClose) {
            this.assertBoardAvailable();
            const normalized = normalizeScope(scope);
            this.assertAuthorized(normalized, "omagents/watchJobs", "session-scope-unauthorized");
            const lifetime = AbortSignal.any([signal, this.lifetime.signal]);
            if (lifetime.aborted)
                return;
            const epoch = ++this.connectionEpoch;
            const wake = new WakeSignal();
            let admittedParents = new Set();
            let closed = false;
            const unsubscribe = this.board.subscribe(() => wake.notify());
            const recheck = setInterval(() => {
                try {
                    // An unscoped watch must reauthorize every parent identity admitted into
                    // its current projection, not just the (always-admitted) empty scope.
                    const scopes = new Set(admittedParents);
                    if (normalized.parentSessionId !== undefined) {
                        scopes.add(normalized.parentSessionId);
                    }
                    let allowed = this.authorizeScope(this.ctx, normalized);
                    for (const parentSessionId of scopes) {
                        if (!this.authorizeScope(this.ctx, { parentSessionId }))
                            allowed = false;
                    }
                    if (!allowed) {
                        wake.fail(scopeDenied("omagents/watchJobs", "session-scope-unauthorized"));
                    }
                }
                catch (error) {
                    wake.fail(error);
                }
            }, this.authorizationRecheckMs);
            recheck.unref?.();
            const close = () => {
                if (closed)
                    return;
                closed = true;
                clearInterval(recheck);
                wake.close();
                // An AsyncGenerator suspended at yield has no pending finally transition;
                // closure itself must still release the Core listener immediately.
                unsubscribe();
            };
            registerClose(close);
            lifetime.addEventListener("abort", close, { once: true });
            try {
                try {
                    await this.reconcile(normalized);
                }
                catch (error) {
                    if (lifetime.aborted || closed)
                        return;
                    throw error;
                }
                if (lifetime.aborted || closed)
                    return;
                if (!this.isScopeStillAuthorized(normalized)) {
                    throw scopeDenied("omagents/watchJobs", "session-scope-unauthorized");
                }
                let sequence = 1;
                let lastHash;
                const baseline = this.buildFrame(normalized, epoch, sequence);
                for (const job of baseline.jobs)
                    admittedParents.add(job.parentSessionId);
                lastHash = stableWatchProjectionHash(baseline.jobs);
                yield baseline;
                while (!lifetime.aborted && !closed) {
                    const signalled = await wake.wait();
                    if (signalled === "closed" || lifetime.aborted)
                        return;
                    // Delivery-time reauthorization: the frame is rebuilt from the latest
                    // Board, so a revoked scope can never receive a stale captured payload.
                    if (!this.isScopeStillAuthorized(normalized)) {
                        throw scopeDenied("omagents/watchJobs", "session-scope-unauthorized");
                    }
                    // Every parent identity admitted into the current projection is
                    // reauthorized before this delivery. A revoked parent closes the stream
                    // with the structured denial instead of yielding a filtered or removal
                    // frame, and the admitted set is never cleared first.
                    for (const parentSessionId of admittedParents) {
                        if (!this.authorizeScope(this.ctx, { parentSessionId })) {
                            throw scopeDenied("omagents/watchJobs", "session-scope-unauthorized");
                        }
                    }
                    const jobs = this.readJobs(normalized);
                    admittedParents.clear();
                    for (const job of jobs)
                        admittedParents.add(job.parentSessionId);
                    const hash = stableWatchProjectionHash(jobs);
                    // Only a stable public projection change yields a frame. Internal Board
                    // revisions, invisible jobs, and clock movement produce nothing.
                    if (hash === lastHash)
                        continue;
                    lastHash = hash;
                    sequence += 1;
                    yield { schemaVersion: 1, connectionEpoch: epoch, sequence, jobs };
                }
            }
            finally {
                lifetime.removeEventListener("abort", close);
                close();
            }
        }
        buildFrame(scope, connectionEpoch, sequence) {
            return {
                schemaVersion: 1,
                connectionEpoch,
                sequence,
                jobs: this.readJobs(scope),
            };
        }
        async reconcile(scope) {
            await this.board.reconcile({
                query: async (job) => {
                    if (scope.parentSessionId !== undefined && job.parentSessionId !== scope.parentSessionId) {
                        return { kind: "active" };
                    }
                    if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) {
                        return { kind: "active" };
                    }
                    return this.tracker.query(job);
                },
            });
        }
        invocationFor(parentSessionId) {
            const kind = principalOf(this.ctx.invocation) === undefined ? "local" : "remote";
            return makeInvocation({
                principal: {
                    host: "dsh",
                    profileId: this.profileId,
                    sessionId: parentSessionId,
                    kind,
                },
                scope: { host: "dsh", profileId: this.profileId, parentSessionId },
            });
        }
        projectJob(job) {
            if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId })) {
                throw jobNotFound(job.id);
            }
            const invocation = this.invocationFor(job.parentSessionId);
            if (!this.isJobInScope(job, invocation))
                throw jobNotFound(job.id);
            return projectJobView(job, invocation, { now: this.board.now() });
        }
        isJobInScope(job, invocation) {
            try {
                return projectJobView(job, invocation, { now: this.board.now() }) !== undefined;
            }
            catch {
                return false;
            }
        }
        assertAuthorized(scope, action, reason) {
            if (!this.authorizeScope(this.ctx, scope))
                throw scopeDenied(action, reason);
        }
        isScopeStillAuthorized(scope) {
            if (!this.authorizeScope(this.ctx, scope))
                return false;
            // A watch must not outlive the authorization decision that admitted it.
            return true;
        }
        readJobs(scope) {
            const jobs = [];
            for (const job of this.board.list(scope)) {
                if (!this.authorizeScope(this.ctx, { parentSessionId: job.parentSessionId }))
                    continue;
                const invocation = this.invocationFor(job.parentSessionId);
                try {
                    jobs.push(projectJobView(job, invocation, { now: this.board.now() }));
                }
                catch {
                    // A job outside the invocation scope is not visible; it is never counted.
                }
            }
            return jobs;
        }
    };
})();
export { OmAgentsRemote };
