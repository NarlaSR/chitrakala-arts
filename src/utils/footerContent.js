// What the public footer may show in its "Connect" column (FIX-04).
//
// Social links can be configured in two places in the admin console: Settings (footer social links) and Contact
// (social links, with a "show social links" switch). The footer shows the links from both, Settings first, never the
// same platform twice, only http(s) addresses, and only what is really configured. When nothing is configured the
// whole "Connect" column is hidden: an empty heading is never shown.

export const SOCIAL_PLATFORMS = [
  { key: 'instagram', label: 'Instagram' },
  { key: 'facebook', label: 'Facebook' },
  { key: 'pinterest', label: 'Pinterest' },
  { key: 'twitter', label: 'Twitter' },
  { key: 'youtube', label: 'YouTube' },
];

export const isHttpUrl = (value) => {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

/** @returns {Array<{ key: string, label: string, url: string }>} */
export const buildFooterSocialLinks = (settings, contact) => {
  const fromSettings = settings && settings.showSocial !== false ? settings.social || {} : {};
  const fromContact = contact && contact.showSocial ? contact.social || {} : {};
  const links = [];
  for (const { key, label } of SOCIAL_PLATFORMS) {
    const url = [fromSettings[key], fromContact[key]].find(isHttpUrl);
    if (url) links.push({ key, label, url: url.trim() });
  }
  return links;
};
