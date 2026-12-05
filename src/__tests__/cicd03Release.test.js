// ARCH-CICD-01 Phase 3: the frontend release marker (<html data-release="...">).
import { releaseCommit, markRelease } from '../utils/release';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';

describe('releaseCommit', () => {
  it('uses the Vercel commit first, then REACT_APP_GIT_COMMIT_SHA', () => {
    expect(releaseCommit({ REACT_APP_VERCEL_GIT_COMMIT_SHA: SHA, REACT_APP_GIT_COMMIT_SHA: OTHER })).toBe(SHA);
    expect(releaseCommit({ REACT_APP_GIT_COMMIT_SHA: OTHER })).toBe(OTHER);
    expect(releaseCommit({ REACT_APP_VERCEL_GIT_COMMIT_SHA: 'main', REACT_APP_GIT_COMMIT_SHA: OTHER })).toBe(OTHER);
  });

  it('normalises case and whitespace', () => {
    expect(releaseCommit({ REACT_APP_GIT_COMMIT_SHA: ` ${SHA.toUpperCase()}\n` })).toBe(SHA);
  });

  it('is "unknown" for anything that is not a full commit, and never echoes it', () => {
    for (const v of [undefined, '', SHA.slice(0, 7), `${SHA}0`, 'https://api.example/x?token=abc']) {
      expect(releaseCommit({ REACT_APP_VERCEL_GIT_COMMIT_SHA: v, REACT_APP_GIT_COMMIT_SHA: v })).toBe('unknown');
    }
    expect(releaseCommit(undefined)).toBe('unknown');
  });
});

describe('markRelease', () => {
  afterEach(() => document.documentElement.removeAttribute('data-release'));

  it('publishes the commit on the <html> element', () => {
    expect(markRelease(document, { REACT_APP_GIT_COMMIT_SHA: SHA })).toBe(SHA);
    expect(document.documentElement.getAttribute('data-release')).toBe(SHA);
  });

  it('publishes "unknown" when no commit is known', () => {
    markRelease(document, {});
    expect(document.documentElement.getAttribute('data-release')).toBe('unknown');
  });
});
