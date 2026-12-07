import {
  appendArchivedTabs,
  clearGitHubRouted,
  getGitHubRoutedSet,
  getSettings,
  getTabActivityMap,
  markGitHubRouted,
  removeTabActivity,
} from './storage';
import type {
  ArchivedTab,
  GitHubCheckResult,
  GitHubGroupResult,
  GitHubGroupTitleFormat,
  TabGroupColor,
} from './types';

export const GITHUB_ORIGIN_PERMISSION = 'https://github.com/*';

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  fullName: string;
}

export type GitHubItemKind = 'pr' | 'issue';

export interface GitHubItemRef extends GitHubRepoRef {
  kind: GitHubItemKind;
  number: number;
  canonicalUrl: string;
}

export type GitHubItemState = 'open' | 'closed' | 'merged' | 'unknown';

const NON_REPO_TOP_LEVEL_PATHS = new Set([
  'about',
  'account',
  'advisories',
  'apps',
  'assets',
  'blog',
  'careers',
  'codespaces',
  'collections',
  'contact',
  'copilot',
  'customer-stories',
  'dashboard',
  'discussions',
  'edu',
  'enterprise',
  'enterprises',
  'events',
  'explore',
  'features',
  'gist',
  'gists',
  'github-copilot',
  'images',
  'import',
  'integrations',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'nonprofit',
  'notifications',
  'organizations',
  'orgs',
  'packages',
  'press',
  'pricing',
  'projects',
  'pulls',
  'raw',
  'readme',
  'repositories',
  'resources',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'solutions',
  'sponsors',
  'stars',
  'status',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
  'why-github',
]);

const REPO_COLOR_PALETTE: TabGroupColor[] = [
  'blue',
  'purple',
  'green',
  'orange',
  'pink',
  'cyan',
  'yellow',
  'red',
];

export function parseGitHubRepo(url: string): GitHubRepoRef | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== 'github.com') {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  const [owner, repo] = segments;
  if (!owner || !repo) return null;
  if (owner.startsWith('.') || repo.startsWith('.')) return null;
  if (NON_REPO_TOP_LEVEL_PATHS.has(owner.toLowerCase())) return null;

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
  };
}

export function parseGitHubItem(url: string): GitHubItemRef | null {
  const repoRef = parseGitHubRepo(url);
  if (!repoRef) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 4) return null;

  const typeSegment = segments[2]?.toLowerCase();
  const numSegment = segments[3];
  if (!numSegment || !/^\d+$/.test(numSegment)) return null;

  const num = Number(numSegment);
  if (!Number.isSafeInteger(num) || num <= 0) return null;

  if (typeSegment === 'pull') {
    return {
      ...repoRef,
      kind: 'pr',
      number: num,
      canonicalUrl: `https://github.com/${repoRef.owner}/${repoRef.repo}/pull/${num}`,
    };
  }

  if (typeSegment === 'issues') {
    return {
      ...repoRef,
      kind: 'issue',
      number: num,
      canonicalUrl: `https://github.com/${repoRef.owner}/${repoRef.repo}/issues/${num}`,
    };
  }

  return null;
}

export function pickRepoGroupColor(fullName: string): TabGroupColor {
  const normalized = fullName.toLowerCase();
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return REPO_COLOR_PALETTE[hash % REPO_COLOR_PALETTE.length] ?? 'blue';
}

export function formatRepoGroupTitle(
  repo: GitHubRepoRef,
  format: GitHubGroupTitleFormat,
): string {
  return format === 'owner/repo' ? repo.fullName : repo.repo;
}

export function isAuthRedirectUrl(finalUrl: string): boolean {
  if (!finalUrl) return false;
  try {
    const parsed = new URL(finalUrl);
    const path = parsed.pathname.toLowerCase();
    return (
      path.startsWith('/login') || path.startsWith('/sessions') || path.includes('/sso')
    );
  } catch {
    return false;
  }
}

function normalizeStateLabel(raw: string): GitHubItemState {
  const text = raw.trim().toLowerCase();
  if (!text) return 'unknown';
  if (text.startsWith('merged') || text === 'merged') return 'merged';
  if (text.startsWith('closed') || text === 'closed') return 'closed';
  if (text.startsWith('open') || text.startsWith('draft')) return 'open';
  return 'unknown';
}

function extractStateFromEmbeddedJson(
  html: string,
  kind: GitHubItemKind,
): GitHubItemState {
  const scriptRegex =
    /<script[^>]*data-target="react-app\.embeddedData"[^>]*>([\s\S]*?)<\/script>/gi;

  for (const match of html.matchAll(scriptRegex)) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      const payload = parsed.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== 'object') continue;

      const directTarget = (kind === 'pr' ? payload.pullRequest : payload.issue) as
        | Record<string, unknown>
        | undefined;
      if (directTarget && typeof directTarget.state === 'string') {
        const state = normalizeStateLabel(directTarget.state);
        if (state !== 'unknown') return state;
      }

      const preloadedQueries = payload.preloadedQueries;
      if (Array.isArray(preloadedQueries)) {
        for (const query of preloadedQueries) {
          const repo = (query as Record<string, unknown> | undefined)?.result as
            | Record<string, unknown>
            | undefined;
          const data = repo?.data as Record<string, unknown> | undefined;
          const repository = data?.repository as Record<string, unknown> | undefined;
          const entity = (kind === 'pr' ? repository?.pullRequest : repository?.issue) as
            | Record<string, unknown>
            | undefined;
          if (entity && typeof entity.state === 'string') {
            const state = normalizeStateLabel(entity.state);
            if (state !== 'unknown') return state;
          }
        }
      }
    } catch {
      // Ignore malformed JSON blocks
    }
  }

  return 'unknown';
}

export function detectGitHubItemState(
  html: string,
  kind: GitHubItemKind,
): GitHubItemState {
  if (!html) return 'unknown';

  // 1. Modern React GitHub header state badge (Issues & new PR experience)
  const headerStateMatch = html.match(
    /<[^>]*data-testid="header-state"[^>]*>([\s\S]*?)<\/[a-z0-9-]+>/i,
  );
  if (headerStateMatch?.[1]) {
    const plainText = headerStateMatch[1].replace(/<[^>]+>/g, ' ').trim();
    const state = normalizeStateLabel(plainText);
    if (state !== 'unknown') return state;
  }

  // 2. Classic GitHub PR / Issue status title attribute
  const statusTitleMatch = html.match(/title="Status:\s*([^"]+)"/i);
  if (statusTitleMatch?.[1]) {
    const state = normalizeStateLabel(statusTitleMatch[1]);
    if (state !== 'unknown') return state;
  }

  // 3. Primer State badge class
  const stateClassMatch = html.match(
    /class="[^"]*\bState\s+State--(merged|closed|open|draft)\b[^"]*"/i,
  );
  if (stateClassMatch?.[1]) {
    const state = normalizeStateLabel(stateClassMatch[1]);
    if (state !== 'unknown') return state;
  }

  // 4. Embedded React JSON payload fallback
  return extractStateFromEmbeddedJson(html, kind);
}

export async function hasGitHubHostPermission(): Promise<boolean> {
  try {
    return await chrome.permissions.contains({
      origins: [GITHUB_ORIGIN_PERMISSION],
    });
  } catch {
    return false;
  }
}

async function fetchGitHubItemState(item: GitHubItemRef): Promise<GitHubItemState> {
  try {
    const res = await fetch(item.canonicalUrl, {
      credentials: 'include',
      redirect: 'follow',
      headers: {
        Accept: 'text/html',
      },
    });

    if (!res.ok) return 'unknown';
    if (isAuthRedirectUrl(res.url)) return 'unknown';

    const html = await res.text();
    return detectGitHubItemState(html, item.kind);
  } catch {
    return 'unknown';
  }
}

export async function groupGitHubTabByRepo(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id == null || tab.windowId == null || !tab.url || tab.pinned) {
    return false;
  }

  const settings = await getSettings();
  if (!settings.github.enabled || !settings.github.groupByRepo) {
    return false;
  }

  const repo = parseGitHubRepo(tab.url);
  if (!repo) return false;

  const repoKey = repo.fullName.toLowerCase();
  const routed = await getGitHubRoutedSet();
  if (routed[String(tab.id)] === repoKey) {
    return false;
  }

  const groupTitle = formatRepoGroupTitle(repo, settings.github.groupTitleFormat);
  const existingGroups = await chrome.tabGroups.query({
    windowId: tab.windowId,
    title: groupTitle,
  });

  const targetGroup = existingGroups[0];
  if (targetGroup) {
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
      title: groupTitle,
      color: pickRepoGroupColor(repo.fullName),
    });
  }

  await markGitHubRouted(tab.id, repoKey);
  return true;
}

export async function groupAllGitHubTabsByRepo(
  windowId?: number,
): Promise<GitHubGroupResult> {
  const settings = await getSettings();
  let targetWindowId = windowId;
  if (targetWindowId == null || targetWindowId === chrome.windows.WINDOW_ID_NONE) {
    const lastWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    targetWindowId = lastWin.id;
  }
  if (targetWindowId == null) {
    return {
      ok: false,
      groupedTabs: 0,
      groupsTouched: 0,
      error: '対象ウィンドウが見つかりません',
    };
  }

  const [tabs, existingGroups] = await Promise.all([
    chrome.tabs.query({ windowId: targetWindowId }),
    chrome.tabGroups.query({ windowId: targetWindowId }),
  ]);

  const groupByTitle = new Map<string, number>();
  for (const g of existingGroups) {
    if (g.title) {
      groupByTitle.set(g.title, g.id);
    }
  }

  const tabsByRepoTitle = new Map<
    string,
    { repo: GitHubRepoRef; tabs: (chrome.tabs.Tab & { id: number })[] }
  >();

  for (const tab of tabs) {
    if (tab.id == null || tab.pinned || !tab.url) continue;
    const repo = parseGitHubRepo(tab.url);
    if (!repo) continue;
    const title = formatRepoGroupTitle(repo, settings.github.groupTitleFormat);
    const entry = tabsByRepoTitle.get(title) ?? { repo, tabs: [] };
    entry.tabs.push(tab as chrome.tabs.Tab & { id: number });
    tabsByRepoTitle.set(title, entry);
  }

  let groupedTabs = 0;
  let groupsTouched = 0;

  for (const [title, { repo, tabs: repoTabs }] of tabsByRepoTitle.entries()) {
    const existingGroupId = groupByTitle.get(title);
    const tabsToMove =
      existingGroupId != null
        ? repoTabs.filter((t) => t.groupId !== existingGroupId)
        : repoTabs;

    if (tabsToMove.length === 0) continue;

    const tabIds = tabsToMove.map((t) => t.id);
    if (existingGroupId != null) {
      await chrome.tabs.group({
        tabIds: tabIds as [number, ...number[]],
        groupId: existingGroupId,
      });
    } else {
      const newGroupId = await chrome.tabs.group({
        tabIds: tabIds as [number, ...number[]],
        createProperties: { windowId: targetWindowId },
      });
      await chrome.tabGroups.update(newGroupId, {
        title,
        color: pickRepoGroupColor(repo.fullName),
      });
      groupByTitle.set(title, newGroupId);
    }

    const repoKey = repo.fullName.toLowerCase();
    await Promise.all(tabIds.map((id) => markGitHubRouted(id, repoKey)));
    groupedTabs += tabIds.length;
    groupsTouched += 1;
  }

  return { ok: true, groupedTabs, groupsTouched };
}

export async function runGitHubCloseCheck(
  options: { force?: boolean } = {},
): Promise<GitHubCheckResult> {
  const settings = await getSettings();
  if (!options.force && !settings.github.enabled) {
    return { ok: true, checkedItems: 0, closedCount: 0 };
  }

  if (!settings.github.closeClosedPrs && !settings.github.closeClosedIssues) {
    return { ok: true, checkedItems: 0, closedCount: 0 };
  }

  const permitted = await hasGitHubHostPermission();
  if (!permitted) {
    return {
      ok: false,
      checkedItems: 0,
      closedCount: 0,
      needsPermission: true,
      error: 'github.com へのアクセス権限が未許可です',
    };
  }

  const [tabs, activityMap] = await Promise.all([
    chrome.tabs.query({}),
    getTabActivityMap(),
  ]);

  const itemsMap = new Map<
    string,
    { item: GitHubItemRef; tabs: (chrome.tabs.Tab & { id: number })[] }
  >();

  for (const tab of tabs) {
    if (tab.id == null || !tab.url || tab.pinned) continue;
    if (settings.github.protectActiveTab && tab.active) continue;

    const item = parseGitHubItem(tab.url);
    if (!item) continue;
    if (item.kind === 'pr' && !settings.github.closeClosedPrs) continue;
    if (item.kind === 'issue' && !settings.github.closeClosedIssues) continue;

    const existing = itemsMap.get(item.canonicalUrl) ?? { item, tabs: [] };
    existing.tabs.push(tab as chrome.tabs.Tab & { id: number });
    itemsMap.set(item.canonicalUrl, existing);
  }

  if (itemsMap.size === 0) {
    return { ok: true, checkedItems: 0, closedCount: 0 };
  }

  const entries = [...itemsMap.values()];
  const stateByUrl = new Map<string, GitHubItemState>();
  const concurrency = 4;

  for (let i = 0; i < entries.length; i += concurrency) {
    const batch = entries.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async ({ item }) => ({
        url: item.canonicalUrl,
        state: await fetchGitHubItemState(item),
      })),
    );
    for (const r of results) {
      stateByUrl.set(r.url, r.state);
    }
  }

  const now = Date.now();
  const toArchive: ArchivedTab[] = [];
  const tabIdsToClose: number[] = [];

  for (const { item, tabs: matchedTabs } of entries) {
    const state = stateByUrl.get(item.canonicalUrl);
    if (state !== 'closed' && state !== 'merged') continue;

    for (const tab of matchedTabs) {
      tabIdsToClose.push(tab.id);
      if (settings.github.archiveBeforeClose) {
        const lastActiveAt =
          activityMap[String(tab.id)] ??
          (tab as chrome.tabs.Tab & { lastAccessed?: number }).lastAccessed ??
          now;
        toArchive.push({
          id: `${now}-${tab.id}-${Math.random().toString(36).slice(2, 7)}`,
          url: tab.url!,
          title: tab.title || tab.url!,
          favIconUrl: tab.favIconUrl,
          archivedAt: now,
          lastActiveAt,
        });
      }
    }
  }

  if (tabIdsToClose.length === 0) {
    return { ok: true, checkedItems: itemsMap.size, closedCount: 0 };
  }

  if (toArchive.length > 0) {
    await appendArchivedTabs(toArchive);
  }

  await chrome.tabs.remove(tabIdsToClose);
  await Promise.all(
    tabIdsToClose.map((id) =>
      Promise.all([removeTabActivity(id), clearGitHubRouted(id)]),
    ),
  );

  return {
    ok: true,
    checkedItems: itemsMap.size,
    closedCount: tabIdsToClose.length,
  };
}
