// Low-level IndexedDB promises and transaction helpers. Domain rules stay out of this module so both production storage and unit-test drivers can share the same transaction discipline.

/**
 * Opens an IndexedDB database and resolves only after the open request succeeds.
 * The upgrade callback receives the database and the raw upgradeneeded event so it can create object stores and seed meta rows inside the versionchange transaction.
 */
export function openDatabase(name, version, upgradeCallback, idbFactory = globalThis.indexedDB) {
    if (!idbFactory || typeof idbFactory.open !== 'function') {
        return Promise.reject(new Error('IndexedDB factory is unavailable'));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        let request;
        try {
            request = idbFactory.open(name, version);
        } catch (error) {
            reject(error);
            return;
        }
        request.onupgradeneeded = event => {
            if (settled) return;
            try {
                upgradeCallback?.(request.result, event);
            } catch (error) {
                // Abort the versionchange transaction so a failed schema setup cannot leave a half-upgraded database behind.
                try { request.transaction?.abort(); } catch { /* The transaction may already be inactive after a fatal upgrade error. */ }
                settled = true;
                reject(error);
            }
        };
        request.onsuccess = () => {
            if (settled) {
                // A late success after an aborted upgrade still owns an open handle; close it instead of leaking the connection.
                try { request.result?.close(); } catch { /* Ignore close races during failed upgrades. */ }
                return;
            }
            settled = true;
            resolve(request.result);
        };
        request.onerror = () => {
            if (settled) return;
            settled = true;
            reject(request.error || new Error(`Failed to open IndexedDB database "${name}"`));
        };
        // Blocked opens must not resolve prematurely; callers can still handle the blocked state through the browser UI, while tests inspect timeout at their own level.
        request.onblocked = () => { /* Keep waiting for the pending versionchange transaction to finish. */ };
    });
}

/**
 * Converts a single IndexedDB request into a promise carrying the request result or its DOMException error.
 */
export function requestToPromise(request) {
    if (!request || typeof request !== 'object') {
        return Promise.reject(new TypeError('requestToPromise expects an IDBRequest-compatible object'));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const onSuccess = () => {
            if (settled) return;
            settled = true;
            resolve(request.result);
        };
        const onError = () => {
            if (settled) return;
            settled = true;
            reject(request.error || new Error('IndexedDB request failed'));
        };
        if (typeof request.addEventListener === 'function') {
            request.addEventListener('success', onSuccess);
            request.addEventListener('error', onError);
        } else {
            request.onsuccess = onSuccess;
            request.onerror = onError;
        }
    });
}

/**
 * Starts a transaction and optionally requests explicit durability for readwrite transactions.
 * Older engines that reject the options object fall back to a default transaction; callers can inspect the returned transaction's durability property or the store health flag to report that fallback honestly.
 */
export function openTransaction(db, storeNames, mode = 'readonly', { durability = 'default' } = {}) {
    if (!db || typeof db.transaction !== 'function') {
        throw new TypeError('openTransaction expects an IDBDatabase-compatible object');
    }
    const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
    if (mode !== 'readonly' && mode !== 'readwrite') {
        throw new TypeError(`Unsupported IndexedDB transaction mode "${mode}"`);
    }
    if (mode === 'readwrite' && durability && durability !== 'default') {
        try {
            return db.transaction(names, mode, { durability });
        } catch (error) {
            if (error instanceof TypeError) {
                return db.transaction(names, mode);
            }
            throw error;
        }
    }
    return db.transaction(names, mode);
}

/**
 * Resolves on transaction `complete` and rejects on `error` or `abort`.
 * Requests alone settling is never enough evidence of durability: only the complete event proves the transaction committed.
 */
export function transactionDone(tx, { durability = 'default' } = {}) {
    if (!tx) {
        return Promise.reject(new TypeError('transactionDone expects an IDBTransaction-compatible object'));
    }
    if (durability && durability !== 'default' && typeof tx.durability === 'string' && tx.durability !== durability) {
        return Promise.reject(new Error(`Transaction durability mismatch: requested "${durability}", received "${tx.durability}"`));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            if (typeof tx.removeEventListener === 'function') {
                tx.removeEventListener('complete', onComplete);
                tx.removeEventListener('error', onError);
                tx.removeEventListener('abort', onAbort);
            }
        };
        const onComplete = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
        };
        const onError = event => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(event?.target?.error || tx.error || new Error('IndexedDB transaction failed'));
        };
        const onAbort = event => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(event?.target?.error || tx.error || new Error('IndexedDB transaction aborted'));
        };
        if (typeof tx.addEventListener === 'function') {
            tx.addEventListener('complete', onComplete);
            tx.addEventListener('error', onError);
            tx.addEventListener('abort', onAbort);
            return;
        }
        // Minimal fallback for tiny test doubles that expose event handler properties instead of EventTarget.
        const previousComplete = tx.oncomplete;
        const previousError = tx.onerror;
        const previousAbort = tx.onabort;
        tx.oncomplete = event => { previousComplete?.(event); onComplete(event); };
        tx.onerror = event => { previousError?.(event); onError(event); };
        tx.onabort = event => { previousAbort?.(event); onAbort(event); };
    });
}

/**
 * Resolves the IDBKeyRange constructor from a test factory or the browser global.
 * The production IDBFactory does not expose KeyRange, whereas test doubles often place it on the factory for isolation.
 */
export function getKeyRangeConstructor(idbFactory = globalThis.indexedDB) {
    const keyRange = idbFactory?.KeyRange ?? globalThis.IDBKeyRange;
    if (!keyRange) {
        throw new Error('IDBKeyRange is unavailable in this environment');
    }
    return keyRange;
}

/**
 * Builds a bounded key range from optional lower/upper keys.
 * Missing bounds become open-ended ranges, and passing neither bound returns null so callers can request an unbounded cursor when that is intended.
 */
export function makeRange(lower = null, upper = null, { lowerOpen = false, upperOpen = false, idbFactory = globalThis.indexedDB } = {}) {
    const KeyRange = getKeyRangeConstructor(idbFactory);
    if (lower == null && upper == null) return null;
    if (lower == null) return KeyRange.upperBound(upper, Boolean(upperOpen));
    if (upper == null) return KeyRange.lowerBound(lower, Boolean(lowerOpen));
    return KeyRange.bound(lower, upper, Boolean(lowerOpen), Boolean(upperOpen));
}

/** Convenience wrapper for an exact-key range used by index scans. */
export function makeOnlyRange(value, { idbFactory = globalThis.indexedDB } = {}) {
    return getKeyRangeConstructor(idbFactory).only(value);
}

/** Convenience wrapper for keys strictly greater than the supplied lower bound. */
export function makeAfterRange(value, { idbFactory = globalThis.indexedDB } = {}) {
    return getKeyRangeConstructor(idbFactory).lowerBound(value, true);
}

/** Convenience wrapper for keys strictly less than the supplied upper bound. */
export function makeBeforeRange(value, { idbFactory = globalThis.indexedDB } = {}) {
    return getKeyRangeConstructor(idbFactory).upperBound(value, true);
}
