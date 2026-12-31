import { registerHooks } from "node:module";

/*
 * The built worker imports `cloudflare:workers`, which exists only in the runtime of Cloudflare, to
 * find out whether that runtime traces requests. Node gets an empty module in its place: nothing is
 * traced, and everything else runs as it was built. Import this before the worker.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "cloudflare:workers") return nextResolve(specifier, context);
    return { shortCircuit: true, format: "module", url: "data:text/javascript,export {};" };
  },
});
