/** The probes: asked every few seconds, by nobody who waits. No line, no metric, no span. */
export const isProbe = (path: string | undefined): boolean => path?.startsWith('/health/') === true;
