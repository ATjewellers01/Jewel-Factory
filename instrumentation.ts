/** Runs once when the server starts. The Node-only work lives in its own file (Next compiles this one for the Edge too). */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./instrumentation-node');
  }
}
