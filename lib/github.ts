import {
  clearGitHubRouted,
  getGitHubRepoGroupMap,
  getGitHubRoutedSet,
  getSettings,
  getTabActivityMap,
  MAX_ARCHIVE_ITEMS,
  markGitHubRouted,
  markGitHubRoutedBatch,
  mergeArchiveEntries,
  removeTabActivity,
  runArchiveTransaction,
  setGitHubRepoGroupId,
} from './storage';
import type {
  ArchivedTab,
  GitHubCheckResult,
  GitHubGroupResult,
  GitHubGroupTitleFormat,
  TabGroupColor,
} from './types';

export const GITHUB_ORIGIN_PERMISSION = 'https://github.com/*';
const FETCH_TIMEOUT_MS = 10_000;

const repoGroupLocks = new Map<string, Promise<unknown>>();

function withRepoGroupLock<T>(
  windowId: number,
  repoKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockKey = `${windowId}:${repoKey}`;
  const prev = repoGroupLocks.get(lockKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (repoGroupLocks.get(lockKey) === cleanup) {
        repoGroupLocks.delete(lockKey);
      }
    },
    () => {
      if (repoGroupLocks.get(lockKey) === cleanup) {
        repoGroupLocks.delete(lockKey);
      }
    },
  );
  repoGroupLocks.set(lockKey, cleanup);
  return next;
}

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
  if (owner.startsWith('.') || repo === '.' || repo === '..') return null;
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
      path === '/login' ||
      path.startsWith('/login/') ||
      path === '/sessions' ||
      path.startsWith('/sessions/') ||
      /^\/orgs\/[^/]+\/sso(?:\/|$)/.test(path) ||
      /^\/enterprises\/[^/]+\/sso(?:\/|$)/.test(path)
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
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(item.canonicalUrl, {
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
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
  } finally {
    clearTimeout(timeoutId);
  }
}

async function findExistingRepoGroupId(
  windowId: number,
  repoKey: string,
  expectedTitle: string,
): Promise<number | undefined> {
  const [repoGroupMap, windowGroups, windowTabs] = await Promise.all([
    getGitHubRepoGroupMap(),
    chrome.tabGroups.query({ windowId }),
    chrome.tabs.query({ windowId }),
  ]);

  const groupIdsInWindow = new Set(windowGroups.map((g) => g.id));
  const ownKey = `${windowId}:${repoKey}`;
  const windowPrefix = `${windowId}:`;
  const claimedByOtherRepo = new Set<number>();
  for (const [key, id] of Object.entries(repoGroupMap)) {
    if (key.startsWith(windowPrefix) && key !== ownKey) {
      claimedByOtherRepo.add(id);
    }
  }

  const storedId = repoGroupMap[ownKey];
  if (
    storedId != null &&
    groupIdsInWindow.has(storedId) &&
    !claimedByOtherRepo.has(storedId)
  ) {
    return storedId;
  }

  // Fallback after session restart: only reuse an unclaimed group with matching
  // title that already contains a tab belonging to this exact owner/repo.
  for (const group of windowGroups) {
    if (group.title !== expectedTitle || claimedByOtherRepo.has(group.id)) continue;
    const hasMatchingRepoTab = windowTabs.some(
      (t) =>
        t.groupId === group.id &&
        t.url != null &&
        parseGitHubRepo(t.url)?.fullName.toLowerCase() === repoKey,
    );
    if (hasMatchingRepoTab) {
      await setGitHubRepoGroupId(windowId, repoKey, group.id);
      return group.id;
    }
  }

  return undefined;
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

  const tabId = tab.id;
  const windowId = tab.windowId;
  const repoKey = repo.fullName.toLowerCase();

  return withRepoGroupLock(windowId, repoKey, async () => {
    let liveTab: chrome.tabs.Tab;
    try {
      liveTab = await chrome.tabs.get(tabId);
    } catch {
      return false;
    }

    if (liveTab.pinned || !liveTab.url || liveTab.windowId !== windowId) {
      return false;
    }
    const liveRepo = parseGitHubRepo(liveTab.url);
    if (!liveRepo || liveRepo.fullName.toLowerCase() !== repoKey) {
      return false;
    }

    const routed = await getGitHubRoutedSet();
    if (routed[String(tabId)] === repoKey) {
      return false;
    }

    const groupTitle = formatRepoGroupTitle(liveRepo, settings.github.groupTitleFormat);
    const existingGroupId = await findExistingRepoGroupId(windowId, repoKey, groupTitle);

    if (existingGroupId != null) {
      if (liveTab.groupId !== existingGroupId) {
        await chrome.tabs.group({
          tabIds: [tabId],
          groupId: existingGroupId,
        });
      }
    } else {
      const newGroupId = await chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId },
      });
      await chrome.tabGroups.update(newGroupId, {
        title: groupTitle,
        color: pickRepoGroupColor(liveRepo.fullName),
      });
      await setGitHubRepoGroupId(windowId, repoKey, newGroupId);
    }

    await markGitHubRouted(tabId, repoKey);
    return true;
  });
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

  const tabs = await chrome.tabs.query({ windowId: targetWindowId });
  const tabsByRepo = new Map<
    string,
    { repo: GitHubRepoRef; tabs: (chrome.tabs.Tab & { id: number })[] }
  >();

  for (const tab of tabs) {
    if (tab.id == null || tab.pinned || !tab.url) continue;
    const repo = parseGitHubRepo(tab.url);
    if (!repo) continue;
    const repoKey = repo.fullName.toLowerCase();
    const entry = tabsByRepo.get(repoKey) ?? { repo, tabs: [] };
    entry.tabs.push(tab as chrome.tabs.Tab & { id: number });
    tabsByRepo.set(repoKey, entry);
  }

  let groupedTabs = 0;
  let groupsTouched = 0;
  let renamedGroups = 0;
  const resolvedWindowId = targetWindowId;

  for (const [repoKey, { repo, tabs: repoTabs }] of tabsByRepo.entries()) {
    const result = await withRepoGroupLock(resolvedWindowId, repoKey, async () => {
      const title = formatRepoGroupTitle(repo, settings.github.groupTitleFormat);
      const existingGroupId = await findExistingRepoGroupId(
        resolvedWindowId,
        repoKey,
        title,
      );

      let titleUpdated = false;
      if (existingGroupId != null) {
        try {
          const existingGroup = await chrome.tabGroups.get(existingGroupId);
          if (existingGroup.title !== title) {
            await chrome.tabGroups.update(existingGroupId, { title });
            titleUpdated = true;
          }
        } catch {
          // Ignore if group disappeared concurrently
        }
      }

      const tabsToMove =
        existingGroupId != null
          ? repoTabs.filter((t) => t.groupId !== existingGroupId)
          : repoTabs;

      if (tabsToMove.length === 0) {
        return { moved: 0, titleUpdated };
      }

      const tabIds = tabsToMove.map((t) => t.id);
      if (existingGroupId != null) {
        await chrome.tabs.group({
          tabIds: tabIds as [number, ...number[]],
          groupId: existingGroupId,
        });
      } else {
        const newGroupId = await chrome.tabs.group({
          tabIds: tabIds as [number, ...number[]],
          createProperties: { windowId: resolvedWindowId },
        });
        await chrome.tabGroups.update(newGroupId, {
          title,
          color: pickRepoGroupColor(repo.fullName),
        });
        await setGitHubRepoGroupId(resolvedWindowId, repoKey, newGroupId);
      }

      await markGitHubRoutedBatch(tabIds.map((tabId) => ({ tabId, repoKey })));
      return { moved: tabIds.length, titleUpdated };
    });

    if (result.moved > 0) {
      groupedTabs += result.moved;
      groupsTouched += 1;
    }
    if (result.titleUpdated) {
      renamedGroups += 1;
    }
  }

  return { ok: true, groupedTabs, groupsTouched, renamedGroups };
}

export async function runGitHubCloseCheck(
  options: { force?: boolean } = {},
): Promise<GitHubCheckResult> {
  const settings = await getSettings();
  if (!options.force && !settings.github.enabled) {
    return { ok: true, checkedItems: 0, closedCount: 0, unknownCount: 0 };
  }

  if (!settings.github.closeClosedPrs && !settings.github.closeClosedIssues) {
    return {
      ok: true,
      checkedItems: 0,
      closedCount: 0,
      unknownCount: 0,
      disabled: true,
    };
  }

  const permitted = await hasGitHubHostPermission();
  if (!permitted) {
    return {
      ok: false,
      checkedItems: 0,
      closedCount: 0,
      unknownCount: 0,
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
    return { ok: true, checkedItems: 0, closedCount: 0, unknownCount: 0 };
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

  let unknownCount = 0;
  const candidateCloseTargets: Array<{ tabId: number; canonicalUrl: string }> = [];

  for (const { item, tabs: matchedTabs } of entries) {
    const state = stateByUrl.get(item.canonicalUrl);
    if (state === 'unknown') {
      unknownCount += 1;
      continue;
    }
    if (state !== 'closed' && state !== 'merged') continue;

    for (const tab of matchedTabs) {
      candidateCloseTargets.push({ tabId: tab.id, canonicalUrl: item.canonicalUrl });
    }
  }

  if (candidateCloseTargets.length === 0) {
    return {
      ok: true,
      checkedItems: itemsMap.size,
      closedCount: 0,
      unknownCount,
    };
  }

  // Revalidate, stage archive, remove tabs, and roll back any failed removals
  // inside a single shared archive transaction so overlapping GitHub checks
  // and Auto-Archive runs cannot race or displace each other's backups.
  const closedEntries = await runArchiveTransaction(
    async ({ readArchive, writeArchive }) => {
      const now = Date.now();
      const validatedTabs: Array<{ tabId: number; archiveEntry: ArchivedTab }> = [];

      for (const target of candidateCloseTargets) {
        if (
          settings.github.archiveBeforeClose &&
          validatedTabs.length >= MAX_ARCHIVE_ITEMS
        ) {
          break;
        }

        let currentTab: chrome.tabs.Tab;
        try {
          currentTab = await chrome.tabs.get(target.tabId);
        } catch {
          continue;
        }

        if (
          currentTab.id == null ||
          currentTab.pinned ||
          currentTab.pendingUrl ||
          (settings.github.protectActiveTab && currentTab.active) ||
          !currentTab.url
        ) {
          continue;
        }

        const currentItem = parseGitHubItem(currentTab.url);
        if (!currentItem || currentItem.canonicalUrl !== target.canonicalUrl) {
          continue;
        }

        const lastActiveAt =
          activityMap[String(currentTab.id)] ??
          (currentTab as chrome.tabs.Tab & { lastAccessed?: number }).lastAccessed ??
          now;

        validatedTabs.push({
          tabId: currentTab.id,
          archiveEntry: {
            id: `${now}-${currentTab.id}-${Math.random().toString(36).slice(2, 7)}`,
            url: currentTab.url,
            title: currentTab.title || currentTab.url,
            favIconUrl: currentTab.favIconUrl,
            archivedAt: now,
            lastActiveAt,
          },
        });
      }

      if (validatedTabs.length === 0) {
        return [];
      }

      let previousArchive: ArchivedTab[] | null = null;
      if (settings.github.archiveBeforeClose) {
        previousArchive = await readArchive();
        await writeArchive(
          mergeArchiveEntries(
            previousArchive,
            validatedTabs.map((entry) => entry.archiveEntry),
          ),
        );
      }

      const closed: typeof validatedTabs = [];
      for (const entry of validatedTabs) {
        let liveTab: chrome.tabs.Tab;
        try {
          liveTab = await chrome.tabs.get(entry.tabId);
        } catch {
          continue;
        }

        if (
          liveTab.id == null ||
          liveTab.pinned ||
          liveTab.pendingUrl ||
          (settings.github.protectActiveTab && liveTab.active) ||
          liveTab.url !== entry.archiveEntry.url
        ) {
          continue;
        }

        try {
          await chrome.tabs.remove(entry.tabId);
          closed.push(entry);
        } catch {
          // Leave failed removals out of `closed` so reconciliation rolls them back.
        }
      }

      if (
        settings.github.archiveBeforeClose &&
        previousArchive !== null &&
        closed.length !== validatedTabs.length
      ) {
        await writeArchive(
          mergeArchiveEntries(
            previousArchive,
            closed.map((entry) => entry.archiveEntry),
          ),
        );
      }

      return closed;
    },
  );

  if (closedEntries.length === 0) {
    return {
      ok: true,
      checkedItems: itemsMap.size,
      closedCount: 0,
      unknownCount,
    };
  }

  await Promise.all(
    closedEntries.map((entry) =>
      Promise.all([removeTabActivity(entry.tabId), clearGitHubRouted(entry.tabId)]),
    ),
  );

  return {
    ok: true,
    checkedItems: itemsMap.size,
    closedCount: closedEntries.length,
    unknownCount,
  };
}
