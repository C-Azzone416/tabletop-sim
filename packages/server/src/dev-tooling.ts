// The one gate for every dev-only route and bypass (#98, #179, #462):
// structurally impossible to activate in production regardless of
// misconfiguration elsewhere. Re-read at call time (not cached at module
// load) so tests can toggle it per-case.
export function devToolingEnabled(): boolean {
  return process.env.ENABLE_DEV_SEED === 'true' && process.env.NODE_ENV !== 'production';
}
