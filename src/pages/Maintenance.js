import React from 'react';
import { useCurrency } from '../context/CurrencyContext';
import '../styles/Maintenance.css';

function Maintenance() {
  // D-3: the studio's name for India, the US storefront's name otherwise.
  const name = useCurrency().countryCode === 'IN' ? 'Chitrakala Sanskriti' : 'Sainar Chitrakala Ventures';
  return (
    <div className="maintenance-page">
      <div className="maintenance-card">
        <h1>{name}</h1>
        <p>This website is temporarily under maintenance. Please check back soon.</p>
      </div>
    </div>
  );
}

export default Maintenance;
