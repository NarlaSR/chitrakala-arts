import React, { useState } from 'react';
import { useCurrency } from '../context/CurrencyContext';
import '../styles/PricingCountry.css';

// ARCH-POS-14 (D-4, D-11): the visitor chooses the pricing country, and the site says which one the prices are for.
const OTHER_CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ '
  + 'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ '
  + 'LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');

const names = (() => {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }); } catch { return null; }
})();
export const countryName = (code) => (names && names.of(code)) || code;

const OTHERS = OTHER_CODES.map((code) => [code, countryName(code)]).sort((a, b) => a[1].localeCompare(b[1]));

export const CountryChoices = ({ idPrefix }) => {
  const { countryCode, setCountryCode } = useCurrency();
  return (
    <div className="pricing-choices" role="group" aria-label="Pricing country">
      {['IN', 'US'].map((code) => (
        <button type="button" key={code} className="pricing-choice" aria-pressed={countryCode === code} onClick={() => setCountryCode(code)}>
          {countryName(code)}
        </button>
      ))}
      <label className="pricing-other" htmlFor={`${idPrefix}-country`}>
        <span className="pricing-hidden">Another country</span>
        <select
          id={`${idPrefix}-country`}
          value={countryCode && !['IN', 'US'].includes(countryCode) ? countryCode : ''}
          onChange={(e) => e.target.value && setCountryCode(e.target.value)}
        >
          <option value="">Another country…</option>
          {OTHERS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </label>
    </div>
  );
};

/** Under the header of every public page: which country the prices are for, or the question. */
export default function PricingCountryBar() {
  const { countryCode } = useCurrency();
  const [changing, setChanging] = useState(false);
  if (!countryCode) {
    return (
      <div className="pricing-bar ask" data-testid="pricing-country-bar">
        <p><strong>Where are you buying from?</strong> Choose your country to see prices.</p>
        <CountryChoices idPrefix="bar" />
      </div>
    );
  }
  return (
    <div className="pricing-bar" data-testid="pricing-country-bar">
      <p>
        Prices are for <strong>{countryName(countryCode)}</strong>, in {countryCode === 'IN' ? 'Indian rupees (₹)' : 'US dollars ($)'}. Shipping and taxes are not included.
        {' '}<button type="button" className="pricing-change" aria-expanded={changing} onClick={() => setChanging(!changing)}>Change country</button>
      </p>
      {changing && <CountryChoices idPrefix="bar" />}
    </div>
  );
}
