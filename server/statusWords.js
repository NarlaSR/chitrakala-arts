// ARCH-POS-14 (W-03): a stored status code in the words a person reads. Messages only: codes and records are unchanged.
const statusWords = (code) => String(code).toLowerCase().replace(/_/g, ' ');
const statusLabel = (code) => statusWords(code).replace(/^./, (c) => c.toUpperCase());

module.exports = { statusWords, statusLabel };
