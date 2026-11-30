// Helpers for public pages whose content is managed in the admin console (About, Contact).
import { buildFooterSocialLinks } from './footerContent';

/** 'NOT_CONFIGURED' when the API says the content does not exist (HTTP 404); otherwise 'UNAVAILABLE'. */
export const aboutLoadErrorKind = (error) =>
  error && error.response && error.response.status === 404 ? 'NOT_CONFIGURED' : 'UNAVAILABLE';

export const ABOUT_MESSAGES = {
  NOT_CONFIGURED: 'Our story page is being prepared. Please check back soon, or get in touch with us through the Contact page.',
  UNAVAILABLE: 'We could not load this page right now. Please try again in a moment, or visit our Contact page.',
};

/** The address as display lines: street, then "city, state zip" with whatever parts exist; [] when there is nothing. */
export const formatAddressLines = (address) => {
  if (!address) return [];
  const street = (address.street || '').trim();
  const cityState = [address.city, address.state].map((s) => (s || '').trim()).filter(Boolean).join(', ');
  const last = [cityState, (address.zip || '').trim()].filter(Boolean).join(' ');
  return [street, last].filter(Boolean);
};

/** True when at least one real contact channel/detail is configured and shown. */
export const hasContactDetails = (info) => {
  if (!info) return false;
  if (Array.isArray(info.emails) && info.emails.length > 0) return true;
  if (info.phone) return true;
  if (info.showAddress && formatAddressLines(info.address).length > 0) return true;
  if (info.showHours && info.hours && (info.hours.weekdays || info.hours.weekend)) return true;
  if (buildFooterSocialLinks(null, info).length > 0) return true;
  return false;
};
