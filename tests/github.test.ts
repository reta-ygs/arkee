import { describe, expect, it } from 'vitest';
import { buildPaletteItems } from '../lib/command-palette';
import {
  detectGitHubItemState,
  formatRepoGroupTitle,
  isAuthRedirectUrl,
  parseGitHubItem,
  parseGitHubRepo,
  pickRepoGroupColor,
} from '../lib/github';
import { DEFAULT_SETTINGS, type PopupState, TAB_GROUP_COLORS } from '../lib/types';

describe('parseGitHubRepo', () => {
  it('parses standard repository URLs and subpaths', () => {
    expect(parseGitHubRepo('https://github.com/octocat/hello-world')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      fullName: 'octocat/hello-world',
    });
    expect(
      parseGitHubRepo('https://github.com/octocat/hello-world/pull/42/files?w=1'),
    ).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      fullName: 'octocat/hello-world',
    });
    expect(parseGitHubRepo('https://github.com/acme/.github/pull/1')).toEqual({
      owner: 'acme',
      repo: '.github',
      fullName: 'acme/.github',
    });
  });

  it('ignores non-repository GitHub top-level paths and other domains', () => {
    expect(parseGitHubRepo('https://github.com/')).toBeNull();
    expect(parseGitHubRepo('https://github.com/octocat')).toBeNull();
    expect(parseGitHubRepo('https://github.com/settings/profile')).toBeNull();
    expect(parseGitHubRepo('https://github.com/notifications/beta')).toBeNull();
    expect(parseGitHubRepo('https://github.com/orgs/myorg/repositories')).toBeNull();
    expect(parseGitHubRepo('https://github.com/pulls')).toBeNull();
    expect(parseGitHubRepo('https://gitlab.com/octocat/hello-world')).toBeNull();
  });
});

describe('parseGitHubItem', () => {
  it('parses pull request URLs including subpages', () => {
    expect(parseGitHubItem('https://github.com/acme/arkee/pull/123')).toEqual({
      owner: 'acme',
      repo: 'arkee',
      fullName: 'acme/arkee',
      kind: 'pr',
      number: 123,
      canonicalUrl: 'https://github.com/acme/arkee/pull/123',
    });
    expect(
      parseGitHubItem('https://github.com/acme/arkee/pull/123/files#diff-abc'),
    ).toEqual({
      owner: 'acme',
      repo: 'arkee',
      fullName: 'acme/arkee',
      kind: 'pr',
      number: 123,
      canonicalUrl: 'https://github.com/acme/arkee/pull/123',
    });
  });

  it('parses issue URLs and ignores non-numeric issue pages', () => {
    expect(parseGitHubItem('https://github.com/acme/arkee/issues/77')).toEqual({
      owner: 'acme',
      repo: 'arkee',
      fullName: 'acme/arkee',
      kind: 'issue',
      number: 77,
      canonicalUrl: 'https://github.com/acme/arkee/issues/77',
    });
    expect(parseGitHubItem('https://github.com/acme/arkee/issues/new')).toBeNull();
    expect(parseGitHubItem('https://github.com/acme/arkee/issues')).toBeNull();
    expect(parseGitHubItem('https://github.com/acme/arkee/pulls')).toBeNull();
  });
});

describe('detectGitHubItemState', () => {
  it('detects state from modern React header-state badge', () => {
    expect(
      detectGitHubItemState(
        '<span data-testid="header-state" class="prc-StateLabel"><span>Closed</span></span>',
        'issue',
      ),
    ).toBe('closed');
    expect(
      detectGitHubItemState('<span data-testid="header-state">Merged</span>', 'pr'),
    ).toBe('merged');
    expect(
      detectGitHubItemState('<span data-testid="header-state">Open</span>', 'issue'),
    ).toBe('open');
    expect(
      detectGitHubItemState('<span data-testid="header-state">Draft</span>', 'pr'),
    ).toBe('open');
  });

  it('detects state from classic title="Status: ..." attribute', () => {
    expect(
      detectGitHubItemState(
        '<span title="Status: Merged" class="State">Merged</span>',
        'pr',
      ),
    ).toBe('merged');
    expect(
      detectGitHubItemState(
        '<span title="Status: Closed as completed">Closed</span>',
        'issue',
      ),
    ).toBe('closed');
    expect(detectGitHubItemState('<span title="Status: Open">Open</span>', 'pr')).toBe(
      'open',
    );
  });

  it('detects state from Primer State class', () => {
    expect(
      detectGitHubItemState('<span class="State State--merged">Merged</span>', 'pr'),
    ).toBe('merged');
    expect(
      detectGitHubItemState('<span class="State State--closed">Closed</span>', 'issue'),
    ).toBe('closed');
  });

  it('detects state from react-app.embeddedData JSON fallback', () => {
    const html = `
      <script type="application/json" data-target="react-app.embeddedData">
        {"payload":{"preloadedQueries":[{"result":{"data":{"repository":{"issue":{"state":"CLOSED"}}}}}]}}
      </script>
    `;
    expect(detectGitHubItemState(html, 'issue')).toBe('closed');
  });

  it('returns unknown on login or unrecognized pages (fail-safe)', () => {
    expect(
      detectGitHubItemState('<html><body>Sign in to GitHub</body></html>', 'pr'),
    ).toBe('unknown');
    expect(detectGitHubItemState('', 'issue')).toBe('unknown');
  });
});

describe('GitHub helpers', () => {
  it('detects auth redirect URLs without matching repo names containing sso', () => {
    expect(isAuthRedirectUrl('https://github.com/login?return_to=%2Facme%2Farkee')).toBe(
      true,
    );
    expect(isAuthRedirectUrl('https://github.com/sessions/two-factor')).toBe(true);
    expect(isAuthRedirectUrl('https://github.com/orgs/acme/sso')).toBe(true);
    expect(isAuthRedirectUrl('https://github.com/enterprises/acme/sso')).toBe(true);
    expect(isAuthRedirectUrl('https://github.com/acme/arkee/pull/1')).toBe(false);
    expect(isAuthRedirectUrl('https://github.com/acme/sso-tools/pull/1')).toBe(false);
  });

  it('picks deterministic valid repo group color and formats title', () => {
    const c1 = pickRepoGroupColor('Acme/Arkee');
    const c2 = pickRepoGroupColor('acme/arkee');
    expect(TAB_GROUP_COLORS).toContain(c1);
    expect(c1).toBe(c2);
    expect(
      formatRepoGroupTitle(
        { owner: 'acme', repo: 'arkee', fullName: 'acme/arkee' },
        'repo',
      ),
    ).toBe('arkee');
    expect(
      formatRepoGroupTitle(
        { owner: 'acme', repo: 'arkee', fullName: 'acme/arkee' },
        'owner/repo',
      ),
    ).toBe('acme/arkee');
  });

  it('exposes GitHub actions in Command Palette', () => {
    const state: PopupState = {
      settings: DEFAULT_SETTINGS,
      archivedTabs: [],
      tabGroups: [],
      otherWindowGroups: [],
      openTabs: [],
      ungroupedCount: 0,
    };
    const items = buildPaletteItems(state, '>github');
    const actionIds = items.map((i) => i.actionId);
    expect(actionIds).toContain('github-close-closed');
    expect(actionIds).toContain('github-group-by-repo');
  });
});
