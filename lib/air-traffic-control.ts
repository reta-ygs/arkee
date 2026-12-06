import { getAtcRoutedSet, getSettings, markAtcRouted } from './storage';
import type { AtcRule } from './types';

export const MAX_ATC_URL_LENGTH = 2048;

// Each unbounded quantifier (and an unanchored start) multiplies the backtracking
// work by the URL length, so the worst case grows like branchProduct * length^degree.
const MAX_ATC_REGEX_DEGREE = 2;
const LARGE_BOUNDED_REPEAT = 16;
const MAX_ATC_REGEX_BRANCH_FACTOR = 256;
const MAX_ATC_REGEX_WORK_BUDGET = 4 * MAX_ATC_URL_LENGTH ** MAX_ATC_REGEX_DEGREE;

const QUANTIFIER_BRACE_RE = /\{(\d+)(,(\d*))?\}/y;
const GROUP_PREFIX_RE = /\?(?:[:=!]|<[=!]|<[^<>]*>)/y;

// Walks the URL once, backtracking only to the most recent `*`, so the work is
// bounded by pattern length × URL length regardless of how many wildcards exist.
export function matchGlob(pattern: string, input: string): boolean {
  const p = pattern.toLowerCase();
  const s = input.toLowerCase();
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || (p[pi] !== '*' && p[pi] === s[si]))) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === '*') {
      starPi = pi++;
      starSi = si;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

interface GroupState {
  hasVariableRepeat: boolean;
  hasAlternation: boolean;
  branchDegree: number;
  maxDegree: number;
  branchProduct: number;
  maxBranchProduct: number;
  branchStepCost: number;
  maxStepCost: number;
  totalWork: number;
  totalBranchFactor: number;
  anchored: boolean;
  atBranchStart: boolean;
}

function createGroupState(): GroupState {
  return {
    hasVariableRepeat: false,
    hasAlternation: false,
    branchDegree: 0,
    maxDegree: 0,
    branchProduct: 1,
    maxBranchProduct: 1,
    branchStepCost: 1,
    maxStepCost: 1,
    totalWork: 0,
    totalBranchFactor: 0,
    anchored: false,
    atBranchStart: true,
  };
}

function readQuantifier(
  pattern: string,
  index: number,
): {
  length: number;
  unbounded: boolean;
  variable: boolean;
  repeats: boolean;
  choices: number;
  min: number;
} | null {
  const ch = pattern[index];
  let length = 0;
  let unbounded = false;
  let variable = false;
  let repeats = false;
  let choices = 1;
  let min = 0;

  if (ch === '*' || ch === '+') {
    length = 1;
    unbounded = true;
    variable = true;
    repeats = true;
    min = ch === '+' ? 1 : 0;
  } else if (ch === '?') {
    length = 1;
    variable = true;
    choices = 2;
  } else if (ch === '{') {
    QUANTIFIER_BRACE_RE.lastIndex = index;
    const m = QUANTIFIER_BRACE_RE.exec(pattern);
    if (!m) return null;
    length = m[0].length;
    min = Number(m[1]);
    if (m[2] !== undefined) {
      const max = m[3] === '' ? Number.POSITIVE_INFINITY : Number(m[3]);
      if (max < min) return null;
      variable = max > min;
      repeats = max > 1;
      unbounded = max - min > LARGE_BOUNDED_REPEAT;
      if (variable && !unbounded) {
        choices = max - min + 1;
      }
    } else {
      repeats = min > 1;
    }
  } else {
    return null;
  }

  if (pattern[index + length] === '?') length++;
  return { length, unbounded, variable, repeats, choices, min };
}

/**
 * Returns a reason why a custom regex rule could backtrack catastrophically on a
 * website-controlled URL, or null if the pattern is considered safe to run.
 */
export function getUnsafeAtcRegexReason(pattern: string): string | null {
  const root = createGroupState();
  const stack: GroupState[] = [root];
  let lastAtom: GroupState | null = null;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    const current = stack[stack.length - 1] ?? root;

    if (ch === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<')) {
        return '後方参照（\\1 など）は使用できません。';
      }
      current.atBranchStart = false;
      lastAtom = null;
      i += 2;
      continue;
    }

    if (ch === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j++;
      while (j < pattern.length && pattern[j] !== ']') {
        j += pattern[j] === '\\' ? 2 : 1;
      }
      current.atBranchStart = false;
      lastAtom = null;
      i = j + 1;
      continue;
    }

    if (ch === '(') {
      current.atBranchStart = false;
      stack.push(createGroupState());
      lastAtom = null;
      i++;
      if (pattern[i] === '?') {
        GROUP_PREFIX_RE.lastIndex = i;
        const m = GROUP_PREFIX_RE.exec(pattern);
        i += m ? m[0].length : 1;
      }
      continue;
    }

    if (ch === ')') {
      if (stack.length === 1) return null;
      const closed = stack.pop();
      if (!closed) return null;
      const parent = stack[stack.length - 1] ?? root;
      parent.hasVariableRepeat ||= closed.hasVariableRepeat;
      parent.hasAlternation ||= closed.hasAlternation;
      parent.branchDegree += Math.max(closed.maxDegree, closed.branchDegree);
      const closedBranchFactor = closed.totalBranchFactor + closed.branchProduct;
      parent.branchProduct = Math.min(
        MAX_ATC_REGEX_BRANCH_FACTOR + 1,
        parent.branchProduct * closedBranchFactor,
      );
      const closedStepCost = Math.max(closed.maxStepCost, closed.branchStepCost);
      parent.branchStepCost = Math.min(
        MAX_ATC_REGEX_WORK_BUDGET + 1,
        parent.branchStepCost + closedStepCost - 1,
      );
      lastAtom = closed;
      i++;
      continue;
    }

    if (ch === '|') {
      current.hasAlternation = true;
      const effectiveDegree =
        current.branchDegree + (stack.length === 1 && !current.anchored ? 1 : 0);
      current.maxDegree = Math.max(current.maxDegree, effectiveDegree);
      current.branchDegree = 0;
      if (stack.length === 1) {
        current.maxBranchProduct = Math.max(
          current.maxBranchProduct,
          current.branchProduct,
        );
        const branchWork =
          current.branchProduct *
          current.branchStepCost *
          MAX_ATC_URL_LENGTH ** effectiveDegree;
        current.totalWork = Math.min(
          MAX_ATC_REGEX_WORK_BUDGET + 1,
          current.totalWork + branchWork,
        );
      } else {
        current.totalBranchFactor = Math.min(
          MAX_ATC_REGEX_BRANCH_FACTOR + 1,
          current.totalBranchFactor + current.branchProduct,
        );
        current.maxStepCost = Math.max(current.maxStepCost, current.branchStepCost);
      }
      current.branchProduct = 1;
      current.branchStepCost = 1;
      current.anchored = false;
      current.atBranchStart = true;
      lastAtom = null;
      i++;
      continue;
    }

    if (ch === '^') {
      if (stack.length === 1 && current.atBranchStart) {
        current.anchored = true;
      }
      current.atBranchStart = false;
      lastAtom = null;
      i++;
      continue;
    }

    const quantifier = readQuantifier(pattern, i);
    if (quantifier) {
      if (
        quantifier.repeats &&
        lastAtom &&
        (lastAtom.hasVariableRepeat || lastAtom.hasAlternation)
      ) {
        return '繰り返し内に繰り返しや | を含むグループ（例: "(a+)+"）は使用できません。';
      }
      if (quantifier.variable) current.hasVariableRepeat = true;
      if (quantifier.unbounded) {
        current.branchDegree++;
      } else if (quantifier.choices > 1) {
        current.branchProduct = Math.min(
          MAX_ATC_REGEX_BRANCH_FACTOR + 1,
          current.branchProduct * quantifier.choices,
        );
      }
      if (quantifier.min > 1) {
        const atomStepCost = lastAtom
          ? Math.max(lastAtom.maxStepCost, lastAtom.branchStepCost)
          : 1;
        current.branchStepCost = Math.min(
          MAX_ATC_REGEX_WORK_BUDGET + 1,
          current.branchStepCost + atomStepCost * (quantifier.min - 1),
        );
      }
      current.atBranchStart = false;
      lastAtom = null;
      i += quantifier.length;
      continue;
    }

    current.atBranchStart = false;
    lastAtom = null;
    i++;
  }

  const lastBranchDegree = root.branchDegree + (root.anchored ? 0 : 1);
  const finalDegree = Math.max(root.maxDegree, lastBranchDegree);
  if (finalDegree > MAX_ATC_REGEX_DEGREE) {
    return '"*" / "+" / "{n,}" が多すぎます。先頭が "^" なら 2 個まで、それ以外は 1 個までにしてください。';
  }
  const finalBranchProduct = Math.max(root.maxBranchProduct, root.branchProduct);
  if (finalBranchProduct > MAX_ATC_REGEX_BRANCH_FACTOR) {
    return '選択（|）や可変長繰り返し（? / {n,m}）の組み合わせが多すぎます。';
  }
  const lastBranchWork =
    root.branchProduct * root.branchStepCost * MAX_ATC_URL_LENGTH ** lastBranchDegree;
  const finalWork = root.totalWork + lastBranchWork;
  if (finalWork > MAX_ATC_REGEX_WORK_BUDGET) {
    return '繰り返しと選択（| / ? / {n,m}）の組み合わせによる探索量が多すぎます。';
  }
  return null;
}

export function matchAtcRule(url: string, rules: AtcRule[]): AtcRule | null {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return null;
  }
  if (url.length > MAX_ATC_URL_LENGTH) {
    return null;
  }

  for (const rule of rules) {
    if (!rule.enabled || !rule.pattern.trim()) continue;
    if (rule.matchType === 'regex') {
      if (getUnsafeAtcRegexReason(rule.pattern)) continue;
      try {
        if (new RegExp(rule.pattern, 'i').test(url)) {
          return rule;
        }
      } catch {
        // Ignore invalid user regex
      }
    } else if (matchGlob(rule.pattern.trim(), url)) {
      return rule;
    }
  }

  return null;
}

export async function routeTabIfMatched(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id == null || tab.windowId == null || !tab.url || tab.pinned) {
    return false;
  }

  const settings = await getSettings();
  if (!settings.atc.enabled || settings.atc.rules.length === 0) {
    return false;
  }

  const rule = matchAtcRule(tab.url, settings.atc.rules);
  if (!rule) return false;

  const routed = await getAtcRoutedSet();
  if (routed[String(tab.id)] === rule.id) {
    return false;
  }

  // Find existing tab group in the same window with matching title
  const existingGroups = await chrome.tabGroups.query({
    windowId: tab.windowId,
    title: rule.groupTitle,
  });

  if (existingGroups.length > 0) {
    const targetGroup = existingGroups[0];
    if (tab.groupId !== targetGroup.id) {
      await chrome.tabs.group({
        tabIds: [tab.id],
        groupId: targetGroup.id,
      });
    }
  } else {
    const newGroupId = await chrome.tabs.group({
      tabIds: [tab.id],
      createProperties: { windowId: tab.windowId },
    });
    await chrome.tabGroups.update(newGroupId, {
      title: rule.groupTitle,
      color: rule.groupColor,
    });
  }

  await markAtcRouted(tab.id, rule.id);
  return true;
}
