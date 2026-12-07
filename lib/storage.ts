import {
  type ArchivedTab,
  DEFAULT_SETTINGS,
  type GroupHomeRecord,
  type Settings,
} from './types';

const KEYS = {
  SETTINGS: 'arkee_settings',
  ARCHIVE: 'arkee_archived_tabs',
  GROUP_HOMES: 'arkee_group_homes',
  TAB_ACTIVITY: 'arkee_tab_activity',
  ATC_ROUTED: 'arkee_atc_routed',
  GITHUB_ROUTED: 'arkee_github_routed',
  GITHUB_REPO_GROUPS: 'arkee_github_repo_groups',
} as const;

export const MAX_ARCHIVE_ITEMS = 2000;

let archiveQueue: Promise<unknown> = Promise.resolve();
let githubRoutedQueue: Promise<unknown> = Promise.resolve();
let githubRepoGroupQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(
  getQueue: () => Promise<unknown>,
  setQueue: (next: Promise<unknown>) => void,
  fn: () => Promise<T>,
): Promise<T> {
  const run = getQueue().then(fn, fn);
  setQueue(
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

function mergeSettings(raw: Partial<Settings> | undefined): Settings {
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  return {
    autoArchive: { ...DEFAULT_SETTINGS.autoArchive, ...raw.autoArchive },
    groupHome: { ...DEFAULT_SETTINGS.groupHome, ...raw.groupHome },
    quickCopy: { ...DEFAULT_SETTINGS.quickCopy, ...raw.quickCopy },
    atc: {
      enabled: raw.atc?.enabled ?? DEFAULT_SETTINGS.atc.enabled,
      rules: raw.atc?.rules ?? DEFAULT_SETTINGS.atc.rules,
    },
    tidyTabs: { ...DEFAULT_SETTINGS.tidyTabs, ...raw.tidyTabs },
    github: { ...DEFAULT_SETTINGS.github, ...raw.github },
  };
}

export async function getSettings(): Promise<Settings> {
  const result = await chrome.storage.local.get(KEYS.SETTINGS);
  return mergeSettings(result[KEYS.SETTINGS] as Partial<Settings> | undefined);
}

export async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [KEYS.SETTINGS]: settings });
}

export async function getArchivedTabs(): Promise<ArchivedTab[]> {
  const result = await chrome.storage.local.get(KEYS.ARCHIVE);
  return (result[KEYS.ARCHIVE] as ArchivedTab[] | undefined) ?? [];
}

export function mergeArchiveEntries(
  existing: ArchivedTab[],
  newItems: ArchivedTab[],
): ArchivedTab[] {
  if (newItems.length === 0) return existing.slice(0, MAX_ARCHIVE_ITEMS);
  const seen = new Set(newItems.map((item) => item.url));
  return [...newItems, ...existing.filter((item) => !seen.has(item.url))].slice(
    0,
    MAX_ARCHIVE_ITEMS,
  );
}

export async function runArchiveTransaction<T>(
  fn: (ctx: {
    readArchive: () => Promise<ArchivedTab[]>;
    writeArchive: (tabs: ArchivedTab[]) => Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  return enqueue(
    () => archiveQueue,
    (next) => {
      archiveQueue = next;
    },
    () =>
      fn({
        readArchive: getArchivedTabs,
        writeArchive: async (tabs: ArchivedTab[]) => {
          await chrome.storage.local.set({
            [KEYS.ARCHIVE]: tabs.slice(0, MAX_ARCHIVE_ITEMS),
          });
        },
      }),
  );
}

export async function saveArchivedTabs(tabs: ArchivedTab[]): Promise<void> {
  await runArchiveTransaction(async ({ writeArchive }) => {
    await writeArchive(tabs);
  });
}

export async function appendArchivedTabs(newItems: ArchivedTab[]): Promise<void> {
  if (newItems.length === 0) return;
  await runArchiveTransaction(async ({ readArchive, writeArchive }) => {
    const existing = await readArchive();
    await writeArchive(mergeArchiveEntries(existing, newItems));
  });
}

export async function getGroupHomes(): Promise<GroupHomeRecord[]> {
  const result = await chrome.storage.local.get(KEYS.GROUP_HOMES);
  return (result[KEYS.GROUP_HOMES] as GroupHomeRecord[] | undefined) ?? [];
}

export async function saveGroupHomes(records: GroupHomeRecord[]): Promise<void> {
  await chrome.storage.local.set({ [KEYS.GROUP_HOMES]: records });
}

export async function getTabActivityMap(): Promise<Record<string, number>> {
  const result = await chrome.storage.session.get(KEYS.TAB_ACTIVITY);
  return (result[KEYS.TAB_ACTIVITY] as Record<string, number> | undefined) ?? {};
}

export async function recordTabActivity(
  tabId: number,
  timestamp = Date.now(),
): Promise<void> {
  const map = await getTabActivityMap();
  map[String(tabId)] = timestamp;
  await chrome.storage.session.set({ [KEYS.TAB_ACTIVITY]: map });
}

export async function removeTabActivity(tabId: number): Promise<void> {
  const map = await getTabActivityMap();
  if (String(tabId) in map) {
    delete map[String(tabId)];
    await chrome.storage.session.set({ [KEYS.TAB_ACTIVITY]: map });
  }
}

export async function getAtcRoutedSet(): Promise<Record<string, string>> {
  const result = await chrome.storage.session.get(KEYS.ATC_ROUTED);
  return (result[KEYS.ATC_ROUTED] as Record<string, string> | undefined) ?? {};
}

export async function markAtcRouted(tabId: number, ruleId: string): Promise<void> {
  const routed = await getAtcRoutedSet();
  routed[String(tabId)] = ruleId;
  await chrome.storage.session.set({ [KEYS.ATC_ROUTED]: routed });
}

export async function clearAtcRouted(tabId: number): Promise<void> {
  const routed = await getAtcRoutedSet();
  if (String(tabId) in routed) {
    delete routed[String(tabId)];
    await chrome.storage.session.set({ [KEYS.ATC_ROUTED]: routed });
  }
}

export async function getGitHubRoutedSet(): Promise<Record<string, string>> {
  const result = await chrome.storage.session.get(KEYS.GITHUB_ROUTED);
  return (result[KEYS.GITHUB_ROUTED] as Record<string, string> | undefined) ?? {};
}

export async function markGitHubRouted(tabId: number, repoKey: string): Promise<void> {
  await enqueue(
    () => githubRoutedQueue,
    (next) => {
      githubRoutedQueue = next;
    },
    async () => {
      const routed = await getGitHubRoutedSet();
      routed[String(tabId)] = repoKey;
      await chrome.storage.session.set({ [KEYS.GITHUB_ROUTED]: routed });
    },
  );
}

export async function markGitHubRoutedBatch(
  entries: Array<{ tabId: number; repoKey: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  await enqueue(
    () => githubRoutedQueue,
    (next) => {
      githubRoutedQueue = next;
    },
    async () => {
      const routed = await getGitHubRoutedSet();
      for (const { tabId, repoKey } of entries) {
        routed[String(tabId)] = repoKey;
      }
      await chrome.storage.session.set({ [KEYS.GITHUB_ROUTED]: routed });
    },
  );
}

export async function clearGitHubRouted(tabId: number): Promise<void> {
  await enqueue(
    () => githubRoutedQueue,
    (next) => {
      githubRoutedQueue = next;
    },
    async () => {
      const routed = await getGitHubRoutedSet();
      if (String(tabId) in routed) {
        delete routed[String(tabId)];
        await chrome.storage.session.set({ [KEYS.GITHUB_ROUTED]: routed });
      }
    },
  );
}

export async function getGitHubRepoGroupMap(): Promise<Record<string, number>> {
  const result = await chrome.storage.session.get(KEYS.GITHUB_REPO_GROUPS);
  return (result[KEYS.GITHUB_REPO_GROUPS] as Record<string, number> | undefined) ?? {};
}

export async function setGitHubRepoGroupId(
  windowId: number,
  repoKey: string,
  groupId: number,
): Promise<void> {
  await enqueue(
    () => githubRepoGroupQueue,
    (next) => {
      githubRepoGroupQueue = next;
    },
    async () => {
      const map = await getGitHubRepoGroupMap();
      map[`${windowId}:${repoKey}`] = groupId;
      await chrome.storage.session.set({ [KEYS.GITHUB_REPO_GROUPS]: map });
    },
  );
}

export async function clearGitHubRepoGroupById(groupId: number): Promise<void> {
  await enqueue(
    () => githubRepoGroupQueue,
    (next) => {
      githubRepoGroupQueue = next;
    },
    async () => {
      const map = await getGitHubRepoGroupMap();
      let changed = false;
      for (const [key, id] of Object.entries(map)) {
        if (id === groupId) {
          delete map[key];
          changed = true;
        }
      }
      if (changed) {
        await chrome.storage.session.set({ [KEYS.GITHUB_REPO_GROUPS]: map });
      }
    },
  );
}
