import type { Check, Ctx, Explanation } from './command.ts';
import { CommandError } from './command.ts';

/**
 * Rules are rows in `rule`, so a tenant changes a threshold by adding a version, not by a code change.
 *
 * definition: {
 *   "checks": [{ "fact": "days", "op": "<=", "value": 5, "label": "At most 5 working days" }, ...],
 *   "on_pass": "approve",            // the only outcome a rule can give
 *   "otherwise": "route_to_manager"  // a person decides
 * }
 */
export interface RuleCheck {
  fact: string;
  op: '<=' | '<' | '>=' | '>' | '==' | '!=';
  value: number | string | boolean;
  label: string;
}
export interface RuleDefinition {
  checks: RuleCheck[];
  on_pass: 'approve';
  otherwise: string;
}
export interface Rule {
  id: string;
  version: number;
  title: string;
  definition: RuleDefinition;
}

export async function loadRule(ctx: Ctx, id: string): Promise<Rule> {
  const [r] = await ctx.q.query<Rule>(
    `select id, version, title, definition from rule where id = $1 and active order by version desc limit 1`,
    [id],
  );
  if (!r) throw new CommandError('RULE_MISSING', `rule ${id} is not set up for this organisation`);
  return r;
}

function compare(actual: unknown, op: RuleCheck['op'], expected: RuleCheck['value']): boolean {
  switch (op) {
    case '<=': return Number(actual) <= Number(expected);
    case '<': return Number(actual) < Number(expected);
    case '>=': return Number(actual) >= Number(expected);
    case '>': return Number(actual) > Number(expected);
    case '==': return actual === expected;
    case '!=': return actual !== expected;
  }
}

/** Evaluates a rule against facts. Every check is reported, passed or not, so the explanation is complete. */
export function evaluate(rule: Rule, facts: Record<string, unknown>): { approved: boolean; checks: Check[] } {
  const checks = rule.definition.checks.map((c) => {
    if (!(c.fact in facts)) throw new Error(`rule ${rule.id} uses unknown fact ${c.fact}`);
    const passed = compare(facts[c.fact], c.op, c.value);
    return { name: c.label, passed, detail: `${c.fact} is ${String(facts[c.fact])}; needs ${c.op} ${String(c.value)}` };
  });
  return { approved: checks.every((c) => c.passed), checks };
}

export function ruleExplanation(rule: Rule, approved: boolean, checks: Check[], summary: string, otherwise: string): Explanation {
  return {
    summary,
    decision: approved ? `Approved by rule ${rule.id} v${rule.version}` : otherwise,
    rule: { id: rule.id, version: rule.version, title: rule.title },
    checks,
  };
}
