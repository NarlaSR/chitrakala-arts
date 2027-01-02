import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRequireAdmin } from '../utils/useRequireAdmin';
import { calculateUsdPrice } from '../utils/priceUtils';
import '../styles/AdminSettings.css';
import { businessDateTime } from '../utils/businessTime';

const AdminSettingsPage = () => {
  const navigate = useNavigate();
  useRequireAdmin();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [logoFile, setLogoFile] = useState(null);
  const [logoPreview, setLogoPreview] = useState('');
  const [settings, setSettings] = useState({
    siteName: '',
    tagline: '',
    copyright: '',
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
  
  // Pricing settings state
  const [pricingSettings, setPricingSettings] = useState({
    fx_rate: 83,
    usd_multiplier: 1.75
  });
  const [fetchingFxRate, setFetchingFxRate] = useState(false);
  const [recalculatingPrices, setRecalculatingPrices] = useState(false);

  // Maintenance mode state
  const [maintenanceMode, setMaintenanceMode] = useState(false);
  const [maintenanceInfo, setMaintenanceInfo] = useState({ updatedAt: null, updatedBy: null });
  const [savingMaintenance, setSavingMaintenance] = useState(false);
  const [loadingMaintenance, setLoadingMaintenance] = useState(true);

  useEffect(() => {
    fetchSettings();
    fetchPricingSettings();
    fetchMaintenanceMode();
  }, []);

  const fetchSettings = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/settings`, {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      
      if (response.ok) {
        const data = await response.json();
        setSettings(data);
        if (data.developer.logo) {
          setLogoPreview(data.developer.logo);
        }
      }
    } catch (error) {
      console.error('Error fetching settings:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleInputChange = (field, value) => {
    setSettings(prev => ({
      ...prev,
      [field]: value
    }));
  };

  const handleSocialChange = (platform, value) => {
    setSettings(prev => ({
      ...prev,
      social: {
        ...prev.social,
        [platform]: value
      }
    }));
  };

  const handleDeveloperChange = (field, value) => {
    setSettings(prev => ({
      ...prev,
      developer: {
        ...prev.developer,
        [field]: value
      }
    }));
  };

  const handleLogoChange = (e) => {
    const file = e.target.files[0];
    if (file) {
      if (file.size > 2 * 1024 * 1024) {
        alert('Logo file size should be less than 2MB');
        return;
      }
      setLogoFile(file);
      const reader = new FileReader();
      reader.onloadend = () => {
        setLogoPreview(reader.result);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSubmit= async (e) => {
    e.preventDefault();

    setSaving(true);
    try {
      const token = localStorage.getItem('authToken');
      const formData = new FormData();
      formData.append('settings', JSON.stringify(settings));
      
      if (logoFile) {
        formData.append('developerLogo', logoFile);
      }

      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/settings`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${token}`
        },
        body: formData
      });

      if (response.ok) {
        const data = await response.json();
        setSettings(data.data);
        if (data.data.developer.logo) {
          setLogoPreview(data.data.developer.logo);
        }
        setLogoFile(null);
        alert('Site settings updated successfully!');
      } else {
        alert('Failed to update site settings');
      }
    } catch (error) {
      console.error('Error updating settings:', error);
      alert('Error updating site settings');
    } finally {
      setSaving(false);
    }
  };

  // Pricing settings functions
  const fetchPricingSettings = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/pricing-settings`, {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      
      if (response.ok) {
        const data = await response.json();
        setPricingSettings({
          fx_rate: data.fx_rate,
          usd_multiplier: data.usd_multiplier
        });
      }
    } catch (error) {
      console.error('Error fetching pricing settings:', error);
    }
  };

  const handlePricingChange = (field, value) => {
    setPricingSettings(prev => ({
      ...prev,
      [field]: parseFloat(value) || 0
    }));
  };

  const handleSavePricingSettings = async () => {
    setSaving(true);
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/pricing-settings`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(pricingSettings)
      });

      if (response.ok) {
        alert('Pricing settings updated successfully!');
      } else {
        alert('Failed to update pricing settings');
      }
    } catch (error) {
      console.error('Error updating pricing settings:', error);
      alert('Error updating pricing settings');
    } finally {
      setSaving(false);
    }
  };

  const handleFetchLatestFxRate = async () => {
    setFetchingFxRate(true);
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/pricing-settings/fetch-fx-rate`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });

      if (response.ok) {
        const data = await response.json();
        setPricingSettings(prev => ({
          ...prev,
          fx_rate: data.fx_rate
        }));
        alert(`Latest FX rate fetched: ${data.fx_rate} INR/USD\nFetched from: ${data.source}\nLast updated: ${businessDateTime(data.last_updated)}`);
      } else {
        alert('Failed to fetch latest FX rate');
      }
    } catch (error) {
      console.error('Error fetching FX rate:', error);
      alert('Error fetching FX rate');
    } finally {
      setFetchingFxRate(false);
    }
  };

  const handleRecalculateAllPrices = async () => {
    setRecalculatingPrices(true);
    try {
      const token = localStorage.getItem('authToken');
      const apiBase = process.env.REACT_APP_API_URL || 'http://localhost:5000';
      const post = (body) => fetch(`${apiBase}/api/artworks/recalculate-prices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify(body),
      });

      // Always save current form values first so the server uses the right FX rate
      const saveResponse = await fetch(`${apiBase}/api/pricing-settings`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(pricingSettings)
      });

      if (!saveResponse.ok) {
        alert('Failed to save pricing settings before recalculating. Please try again.');
        return;
      }

      // FIX-06: show what WOULD change first (nothing is written by a preview), then ask.
      const previewResponse = await post({ preview: true });
      if (!previewResponse.ok) { alert('Failed to preview the price recalculation. Nothing was changed.'); return; }
      const p = await previewResponse.json();
      const lines = [
        `This will recalculate the USD price of ${p.to_update} artwork(s) using FX ${p.fx_rate} INR/USD and multiplier ${p.multiplier}x.`,
        `${p.changed_count} price(s) would change; ${p.material_count} by more than ${p.material_threshold_percent}% (largest increase ${p.max_increase_percent}%, largest decrease ${p.max_decrease_percent}%).`,
        p.skipped_legacy_sizes > 0
          ? `${p.skipped_legacy_sizes} artwork(s) with existing size prices are NOT recalculated (their published size prices are kept until a reconciliation is approved).`
          : null,
        'Customer quotes already given are never changed.',
        '',
        'Do you want to apply this?',
      ].filter((l) => l !== null);
      if (!window.confirm(lines.join('\n'))) return;

      const response = await post({ acknowledge_material_change: p.material_count > 0 });

      if (response.ok) {
        const data = await response.json();
        alert(`Recalculated prices for ${data.count} artworks.${data.skipped_legacy_sizes ? ` ${data.skipped_legacy_sizes} artwork(s) with legacy size prices were skipped.` : ''}`);
      } else {
        alert('Failed to recalculate prices');
      }
    } catch (error) {
      console.error('Error recalculating prices:', error);
      alert('Error recalculating prices');
    } finally {
      setRecalculatingPrices(false);
    }
  };

  // Maintenance mode functions
  const fetchMaintenanceMode = async () => {
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/admin/settings/maintenance-mode`, {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });

      if (response.ok) {
        const data = await response.json();
        setMaintenanceMode(!!data.maintenanceMode);
        setMaintenanceInfo({ updatedAt: data.updatedAt, updatedBy: data.updatedBy });
      }
    } catch (error) {
      console.error('Error fetching maintenance mode:', error);
    } finally {
      setLoadingMaintenance(false);
    }
  };

  const handleToggleMaintenanceMode = async () => {
    const nextValue = !maintenanceMode;

    if (nextValue) {
      const confirmed = window.confirm(
        'Turn on maintenance mode for the public website? Admin access will remain available.'
      );
      if (!confirmed) return;
    }

    setSavingMaintenance(true);
    try {
      const token = localStorage.getItem('authToken');
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/admin/settings/maintenance-mode`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ maintenanceMode: nextValue })
      });

      if (response.ok) {
        const data = await response.json();
        setMaintenanceMode(!!data.maintenanceMode);
        setMaintenanceInfo({ updatedAt: data.updatedAt, updatedBy: data.updatedBy });
        alert(`Maintenance mode turned ${data.maintenanceMode ? 'ON' : 'OFF'}. This takes effect immediately - no redeploy needed.`);
      } else {
        alert('Failed to update maintenance mode');
      }
    } catch (error) {
      console.error('Error updating maintenance mode:', error);
      alert('Error updating maintenance mode');
    } finally {
      setSavingMaintenance(false);
    }
  };

  if (loading) {
    return <div className="admin-settings-loading">Loading settings...</div>;
  }

  return (
    <div className="admin-settings-container">
      <div className="admin-settings-header">
        <button onClick={() => navigate('/ckk-secure-admin/dashboard')} className="back-button">
          ← Back to Dashboard
        </button>
        <h1>Site Settings</h1>
      </div>

      <form onSubmit={handleSubmit} className="admin-settings-form">
        {/* General Settings */}
        <section className="settings-section">
          <h2>General Information</h2>
          
          <div className="form-group">
            <label htmlFor="siteName">Site Name</label>
            <input
              type="text"
              id="siteName"
              value={settings.siteName}
              onChange={(e) => handleInputChange('siteName', e.target.value)}
              placeholder="Chitrakala Sanskriti"
            />
            <small>Not shown on the public website. The storefront names are fixed: Sainar Chitrakala Ventures (US) and Chitrakala Sanskriti (India).</small>
          </div>

          <div className="form-group">
            <label htmlFor="tagline">Tagline</label>
            <input
              type="text"
              id="tagline"
              value={settings.tagline}
              onChange={(e) => handleInputChange('tagline', e.target.value)}
              placeholder="Showcasing the beauty of handcrafted art"
            />
          </div>

          <div className="form-group">
            <label htmlFor="copyright">Copyright Text</label>
            <input
              type="text"
              id="copyright"
              value={settings.copyright}
              onChange={(e) => handleInputChange('copyright', e.target.value)}
              placeholder="© {year} Chitrakala Sanskriti. All rights reserved."
            />
            <small>Not shown on the public website at present.</small>
          </div>
        </section>

        {/* Social Media */}
        <section className="settings-section">
          <div className="section-header">
            <h2>Social Media Links</h2>
            <label className="toggle">
              <input
                type="checkbox"
                checked={settings.showSocial}
                onChange={(e) => handleInputChange('showSocial', e.target.checked)}
              />
              <span>Show social links</span>
            </label>
          </div>

          <div className="form-group">
            <label htmlFor="facebook">Facebook URL</label>
            <input
              type="url"
              id="facebook"
              value={settings.social.facebook}
              onChange={(e) => handleSocialChange('facebook', e.target.value)}
              placeholder="https://facebook.com/yourpage"
            />
          </div>

          <div className="form-group">
            <label htmlFor="instagram">Instagram URL</label>
            <input
              type="url"
              id="instagram"
              value={settings.social.instagram}
              onChange={(e) => handleSocialChange('instagram', e.target.value)}
              placeholder="https://instagram.com/yourprofile"
            />
          </div>

          <div className="form-group">
            <label htmlFor="pinterest">Pinterest URL</label>
            <input
              type="url"
              id="pinterest"
              value={settings.social.pinterest}
              onChange={(e) => handleSocialChange('pinterest', e.target.value)}
              placeholder="https://pinterest.com/yourprofile"
            />
          </div>

          <div className="form-group">
            <label htmlFor="twitter">Twitter/X URL</label>
            <input
              type="url"
              id="twitter"
              value={settings.social.twitter}
              onChange={(e) => handleSocialChange('twitter', e.target.value)}
              placeholder="https://twitter.com/yourprofile"
            />
          </div>

          <div className="form-group">
            <label htmlFor="youtube">YouTube URL</label>
            <input
              type="url"
              id="youtube"
              value={settings.social.youtube}
              onChange={(e) => handleSocialChange('youtube', e.target.value)}
              placeholder="https://youtube.com/yourchannel"
            />
          </div>
        </section>

        {/* Developer Credit */}
        <section className="settings-section">
          <div className="section-header">
            <h2>Developer Credit</h2>
            <label className="toggle">
              <input
                type="checkbox"
                checked={settings.developer.showCredit}
                onChange={(e) => handleDeveloperChange('showCredit', e.target.checked)}
              />
              <span>Show developer credit</span>
            </label>
          </div>

          <div className="form-group">
            <label htmlFor="developerName">Developer Name</label>
            <input
              type="text"
              id="developerName"
              value={settings.developer.name}
              onChange={(e) => handleDeveloperChange('name', e.target.value)}
              placeholder="SaiNar Tech Group"
            />
          </div>

          <div className="form-group">
            <label htmlFor="developerWebsite">Developer Website</label>
            <input
              type="url"
              id="developerWebsite"
              value={settings.developer.website}
              onChange={(e) => handleDeveloperChange('website', e.target.value)}
              placeholder="https://yourwebsite.com"
            />
          </div>

          <div className="form-group">
            <label htmlFor="developerLogo">Developer Logo</label>
            {logoPreview && (
              <div className="logo-preview">
                <img src={logoPreview} alt="Developer logo preview" />
              </div>
            )}
            <input
              type="file"
              id="developerLogo"
              accept="image/*"
              onChange={handleLogoChange}
            />
            <small>Recommended: 150px × 40px, PNG with transparent background, max 2MB</small>
          </div>
        </section>

        {/* Maintenance Mode */}
        <section className="settings-section">
          <div className="section-header">
            <h2>Maintenance Mode</h2>
            <label className="toggle">
              <input
                type="checkbox"
                checked={maintenanceMode}
                disabled={loadingMaintenance || savingMaintenance}
                onChange={handleToggleMaintenanceMode}
              />
              <span>Maintenance Mode {maintenanceMode ? 'ON' : 'OFF'}</span>
            </label>
          </div>
          <p className="section-description">
            When enabled, public visitors will see a temporary maintenance message instead of the
            homepage, gallery, or artwork pages. Admin login and the admin dashboard remain
            available. Changes take effect immediately for the public site - no code changes or
            redeploy required.
          </p>
          {maintenanceInfo.updatedAt && (
            <small>
              Last changed: {businessDateTime(maintenanceInfo.updatedAt)}
              {maintenanceInfo.updatedBy ? ` by ${maintenanceInfo.updatedBy}` : ''}
            </small>
          )}
        </section>

        {/* Pricing Settings */}
        <section className="settings-section">
          <h2>Pricing Configuration</h2>
          <p className="section-description">
            Configure currency conversion for artwork pricing. INR is the master price; USD is auto-calculated using the formula: <strong>USD = (INR ÷ FX Rate) × USD Multiplier</strong>
          </p>

          <div className="form-group">
            <label htmlFor="fxRate">FX Rate (INR per USD)</label>
            <input
              type="number"
              id="fxRate"
              step="0.01"
              min="1"
              value={pricingSettings.fx_rate}
              onChange={(e) => handlePricingChange('fx_rate', e.target.value)}
            />
            <small>Current exchange rate: How many INR equals 1 USD (e.g., 83.25)</small>
          </div>

          <div className="pricing-actions">
            <button
              type="button"
              className="fetch-fx-button"
              onClick={handleFetchLatestFxRate}
              disabled={fetchingFxRate || saving}
            >
              {fetchingFxRate ? 'Fetching...' : '🌐 Fetch Latest FX Rate'}
            </button>
          </div>

          <div className="form-group">
            <label htmlFor="usdMultiplier">USD Multiplier</label>
            <input
              type="number"
              id="usdMultiplier"
              step="0.01"
              min="1"
              value={pricingSettings.usd_multiplier}
              onChange={(e) => handlePricingChange('usd_multiplier', e.target.value)}
            />
            <small>Markup factor for USD pricing (e.g., 1.75 for 75% markup). Default: 1.75x</small>
          </div>

          <div className="pricing-example">
            <strong>Example Calculation:</strong>
            <p>
              If an artwork is ₹{(8300).toLocaleString('en-IN')} INR:<br/>
              USD = (₹8,300 ÷ {pricingSettings.fx_rate}) × {pricingSettings.usd_multiplier} 
              = ${calculateUsdPrice(8300, pricingSettings.fx_rate, pricingSettings.usd_multiplier)}
              (after tiered rounding: under $100 ends in .99, $100–$499 ends in 9, $500+ in steps of $50)
            </p>
          </div>

          <div className="pricing-actions-group">
            <button
              type="button"
              className="save-pricing-button"
              onClick={handleSavePricingSettings}
              disabled={saving || fetchingFxRate || recalculatingPrices}
            >
              {saving ? 'Saving...' : '💾 Save Pricing Settings'}
            </button>

            <button
              type="button"
              className="recalculate-button"
              onClick={handleRecalculateAllPrices}
              disabled={saving || fetchingFxRate || recalculatingPrices}
            >
              {recalculatingPrices ? 'Recalculating...' : '🔄 Recalculate All Prices'}
            </button>
          </div>

          <div className="pricing-warning">
            <strong>⚠️ Important:</strong> "Recalculate All Prices" shows a preview first and changes nothing until you confirm.
            Artworks that already have size prices are skipped, so published size prices never change silently. Quotes already given to
            customers are never changed. New artworks automatically use the current settings.
          </div>
        </section>

        <div className="form-actions">
          <button 
            type="button" 
            onClick={() => navigate('/ckk-secure-admin/dashboard')} 
            className="cancel-button"
            disabled={saving}
          >
            Cancel
          </button>
          <button 
            type="submit" 
            className="save-button"
            disabled={saving}
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      </form>
    </div>
  );
};

export default AdminSettingsPage;
