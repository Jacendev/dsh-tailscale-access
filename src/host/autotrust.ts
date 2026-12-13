/**
 * Auto-trust config transforms: pure decisions for rewriting the
 * profile's `connection` / `web-runtime` rows so the tailnet DNS name
 * is trusted without dropping `--trusted-host` / `--public-url` flag
 * contributions. Process lifecycle (when to edit, how to poll) lives
 * in `controller.ts`; this module only decides set/skip/refuse.
 *
 * The shipped rows express flag values as `!!js` expressions:
 *   connection.trustedHosts = !!js ctx.webStartup.trustedHosts
 *   web-runtime.publicUrl   = !!js ctx.webStartup.publicUrl
 * Replacing either with a plain literal would silently stop honoring
 * `--trusted-host`/`--public-url` on later launches. The transforms
 * below therefore keep flag contribution and append the tailnet DNS
 * name. configEditor round-trips `{ __jsExpr }` single-key maps back
 * to `!!js` scalars when it writes the profile patch.
 */

import type { AccessLanguage } from '../shared/types.ts';

/** Structural slice of the profile configEditor service (ctx.configEditor). */
export interface ConfigEditorLike {
  entries(): Array<{ options: { id: string; name?: string } }>;
  /**
   * Read inherited + explicit-override layers per entry. Optional in this
   * structural slice: when present (the real service has it), autoTrust
   * decides skip/refuse from the read values and never calls `edit` for
   * them.
   */
  configuration?(): Array<{
    entry: { options: { id: string; name?: string } };
    inherited: Record<string, unknown>;
    override: Record<string, unknown>;
  }>;
  edit(
    entry: { options: { id: string; name?: string } },
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>;
}

export type ConfigTransform =
  | { action: 'set'; value: unknown }
  | { action: 'skip' }
  | { action: 'refuse'; reason: string };

/** Internal control-flow sentinel: abort an edit-probe without writing. */
export class AutoTrustAbort extends Error {
  readonly outcome: ConfigTransform;
  constructor(outcome: ConfigTransform) {
    super('auto-trust edit aborted before write');
    this.outcome = outcome;
  }
}

/**
 * Strict lowercase hostname: labels 1–63 chars, total ≤253, no uppercase.
 * The value is embedded verbatim into `!!js` expressions and compared
 * against DSH trusted-host state, so anything looser risks a mismatch (or worse).
 */
const DNS_HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function isValidDnsHost(value: string): boolean {
  return DNS_HOST_RE.test(value) && value.length <= 253;
}

function jsExprOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === 1 && typeof record.__jsExpr === 'string' ? record.__jsExpr : null;
}

/** Whole-quoted-literal match: `fakeexample.ts.net` must not "contain" `example.ts.net`. */
function exprContainsQuoted(expr: string, value: string): boolean {
  return expr.includes(`'${value}'`) || expr.includes(`"${value}"`);
}

export function nextTrustedHosts(current: unknown, dnsName: string, language: AccessLanguage = 'zh'): ConfigTransform {
  const en = language === 'en';
  const literal = `'${dnsName}'`;
  if (current === undefined || current === null) {
    return { action: 'set', value: { __jsExpr: `[${literal}, ...(ctx.webStartup.trustedHosts ?? [])]` } };
  }
  const expr = jsExprOf(current);
  if (expr !== null) {
    if (exprContainsQuoted(expr, dnsName)) return { action: 'skip' };
    if (expr.trim() === 'ctx.webStartup.trustedHosts') {
      return { action: 'set', value: { __jsExpr: `[${literal}, ...ctx.webStartup.trustedHosts]` } };
    }
    return {
      action: 'refuse',
      reason: en
        ? `connection.trustedHosts is a custom expression (${expr}); not auto-rewritten`
        : `connection.trustedHosts 是自定义表达式（${expr}），未自动改写`,
    };
  }
  if (Array.isArray(current)) {
    if (current.includes(dnsName)) return { action: 'skip' };
    return { action: 'set', value: [...current, dnsName] };
  }
  return {
    action: 'refuse',
    reason: en
      ? 'connection.trustedHosts has an unrecognized shape; not auto-rewritten'
      : 'connection.trustedHosts 形态不识别，未自动改写',
  };
}

export function nextPublicUrl(current: unknown, accessUrl: string, language: AccessLanguage = 'zh'): ConfigTransform {
  const en = language === 'en';
  if (current === undefined || current === null) {
    return { action: 'set', value: { __jsExpr: `ctx.webStartup.publicUrl ?? '${accessUrl}'` } };
  }
  const expr = jsExprOf(current);
  if (expr !== null) {
    if (exprContainsQuoted(expr, accessUrl)) return { action: 'skip' };
    if (expr.trim() === 'ctx.webStartup.publicUrl') {
      return { action: 'set', value: { __jsExpr: `ctx.webStartup.publicUrl ?? '${accessUrl}'` } };
    }
    return {
      action: 'refuse',
      reason: en
        ? `web-runtime.publicUrl is a custom expression (${expr}); not auto-rewritten`
        : `web-runtime.publicUrl 是自定义表达式（${expr}），未自动改写`,
    };
  }
  if (typeof current === 'string') {
    // A literal publicUrl is an explicit owner choice; never override it.
    return { action: 'skip' };
  }
  return {
    action: 'refuse',
    reason: en
      ? 'web-runtime.publicUrl has an unrecognized shape; not auto-rewritten'
      : 'web-runtime.publicUrl 形态不识别，未自动改写',
  };
}
