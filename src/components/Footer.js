import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useCurrency } from '../context/CurrencyContext';
import { buildFooterSocialLinks } from '../utils/footerContent';
import '../styles/Footer.css';

const Footer = () => {
  const [settings, setSettings] = useState({
    siteName: 'Chitrakala Arts',
    tagline: 'Showcasing the beauty of handcrafted art',
    copyright: '© {year} Chitrakala Arts. All rights reserved.',
    social: {
      facebook: '',
      instagram: '',
      pinterest: '',
      twitter: '',
      youtube: ''
    },
    developer: {
      name: '',
      logo: '',
      website: '',
      showCredit: true
    },
    showSocial: true
  });

  const [contact, setContact] = useState(null);

  useEffect(() => {
    fetchSettings();
    fetchContact();
  }, []);

  const { countryCode } = useCurrency();

  // The approved names (D-3), the same as the header and the copyright line.
  const displayName = countryCode === 'IN' ? 'Chitrakala Sanskriti' : 'Sainar Chitrakala Ventures';
  const displayCopyright = countryCode === 'IN'
    ? '© {year} Chitrakala Sanskriti. All rights reserved.'
    : '© {year} Sainar Chitrakala Ventures. All rights reserved.';

  const fetchSettings = async () => {
    try {
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/settings`);
      if (response.ok) {
        const data = await response.json();
        setSettings(data);
      }
    } catch (error) {
      console.error('Error fetching settings:', error);
    }
  };

  // Social links may also be configured on the Contact page; a failure here simply means "no extra links".
  const fetchContact = async () => {
    try {
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/contact`);
      if (response.ok) setContact(await response.json());
    } catch (error) {
      console.error('Error fetching contact info for the footer:', error);
    }
  };

  const formatCopyright = (text) => {
    return text.replace('{year}', new Date().getFullYear());
  };

  const socialLinks = buildFooterSocialLinks(settings, contact);

  return (
    <footer className="footer">
      <div className="footer-container">
        <div className="footer-section">
          <h3>{displayName}</h3>
          <p>{settings.tagline}</p>
        </div>
        
        <div className="footer-section">
          <h4>Quick Links</h4>
          <ul>
            <li><Link to="/">Home</Link></li>
            <li><Link to="/about">About</Link></li>
            <li><Link to="/contact">Contact</Link></li>
          </ul>
        </div>
        
        <div className="footer-section">
          <h4>Categories</h4>
          <ul>
            <li><Link to="/category/dot-mandala">Dot Mandala Art</Link></li>
            <li><Link to="/category/lippan-art">Lippan Art</Link></li>
            <li><Link to="/category/textile-design">Textile Designing</Link></li>
          </ul>
        </div>
        
        {socialLinks.length > 0 && (
          <div className="footer-section" data-testid="footer-connect">
            <h4>Connect</h4>
            <div className="social-links">
              {socialLinks.map(link => (
                <a
                  key={link.key}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={link.label}
                >
                  {link.label}
                </a>
              ))}
            </div>
          </div>
        )}
      </div>
      
      <div className="footer-bottom">
        <p>{formatCopyright(displayCopyright)}</p>
        {settings.developer.showCredit && settings.developer.name && (
          <div className="developer-credit">
            <span>Designed & Developed by </span>
            {settings.developer.website ? (
              <a 
                href={settings.developer.website} 
                target="_blank" 
                rel="noopener noreferrer"
                className="developer-link"
              >
                {settings.developer.logo && (
                  <img 
                    src={settings.developer.logo} 
                    alt={settings.developer.name}
                    className="developer-logo"
                  />
                )}
                <span>{settings.developer.name}</span>
              </a>
            ) : (
              <>
                {settings.developer.logo && (
                  <img 
                    src={settings.developer.logo} 
                    alt={settings.developer.name}
                    className="developer-logo"
                  />
                )}
                <span>{settings.developer.name}</span>
              </>
            )}
          </div>
        )}
      </div>
    </footer>
  );
};

export default Footer;

