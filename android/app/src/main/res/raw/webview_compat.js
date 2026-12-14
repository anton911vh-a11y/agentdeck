(() => {
    // Older Android WebView providers may be missing these APIs used by DSH.
    if (typeof Promise.withResolvers !== "function") {
        Object.defineProperty(Promise, "withResolvers", {
            configurable: true,
            writable: true,
            value: function () {
                let resolve, reject;
                const promise = new this((ok, fail) => {
                    resolve = ok;
                    reject = fail;
                });
                return { promise, resolve, reject };
            },
        });
    }

    if (typeof AbortSignal.any !== "function") {
        Object.defineProperty(AbortSignal, "any", {
            configurable: true,
            writable: true,
            value: function (inputs) {
                const signals = [...new Set(inputs)];
                if (signals.some(signal => !(signal instanceof AbortSignal))) {
                    throw new TypeError("Expected AbortSignal entries");
                }
                const controller = new AbortController();
                const alreadyAborted = signals.find(signal => signal.aborted);
                if (alreadyAborted) {
                    controller.abort(alreadyAborted.reason);
                    return controller.signal;
                }
                const abort = event => {
                    for (const signal of signals) signal.removeEventListener("abort", abort);
                    controller.abort(event.target.reason);
                };
                for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
                return controller.signal;
            },
        });
    }
})();
