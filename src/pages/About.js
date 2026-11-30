import React, { useState, useEffect } from 'react';
import { aboutAPI } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { Link } from 'react-router-dom';
import { aboutLoadErrorKind, ABOUT_MESSAGES } from '../utils/publicContent';
import '../styles/About.css';

const About = () => {
  const [aboutData, setAboutData] = useState(null);
  const [loadError, setLoadError] = useState('UNAVAILABLE');
  const [loading, setLoading] = useState(true);
  const { countryCode } = useCurrency();

  const isIndia = countryCode === 'IN';

  const aboutHeroTitle = isIndia
    ? 'About ChitraKala Sanskriti'
    : 'About Sainar Chitrakala Ventures';

  const aboutHeroSubtitle = isIndia
    ? 'Where tradition meets contemporary artistry'
    : 'Bringing authentic Indian art to the American market';

  useEffect(() => {
    const loadAboutData = async () => {
      try {
        const data = await aboutAPI.get();
        setAboutData(data);
      } catch (error) {
        console.error('Failed to load about page:', error);
        setLoadError(aboutLoadErrorKind(error));
      } finally {
        setLoading(false);
      }
    };
    loadAboutData();
  }, []);

  if (loading) {
    return (
      <div className="about-page">
        <div className="container">
          <div className="loading">Loading...</div>
        </div>
      </div>
    );
  }

  if (!aboutData) {
    return (
      <div className="about-page">
        <div className="about-unavailable">
          <h1>About us</h1>
          <p data-testid="about-unavailable">{ABOUT_MESSAGES[loadError]}</p>
          <p><Link to="/contact">Contact us</Link></p>
        </div>
      </div>
    );
  }

  // Content comes from the admin console and may be partly filled in: every block is optional and an empty one is
  // simply not shown, so one missing field can never blank the whole page.
  const story = aboutData.story || {};
  const paragraphs = Array.isArray(story.paragraphs) ? story.paragraphs.filter(Boolean) : [];
  const artForms = Array.isArray(aboutData.artForms) ? aboutData.artForms : [];
  const process = aboutData.process || {};
  const commitment = aboutData.commitment || {};

  return (
    <div className="about-page">
      <div className="about-hero">
        <h1>{aboutHeroTitle}</h1>
        <p>{aboutHeroSubtitle}</p>
      </div>

      {!isIndia && (
        <div className="about-partner-banner">
          <p>
            The artworks on this site are created by <strong>Chitrakala Sanskriti</strong> (India),
            our founding partner studio. <strong>Sainar Chitrakala Ventures</strong> (USA) exclusively
            curates and distributes their handcrafted works to customers across the United States.
            The story below is theirs.
          </p>
        </div>
      )}

      <div className="container">
        {(story.title || paragraphs.length > 0 || story.image) && (
          <section className="about-section" data-testid="about-story">
            {story.title && <h2>{story.title}</h2>}
            {paragraphs.map((paragraph, index) => (
              <p key={index}>{paragraph}</p>
            ))}
            {story.image && (
              <div className="story-image">
                <img src={story.image} alt="Our Story" />
              </div>
            )}
          </section>
        )}

        {artForms.length > 0 && (
          <section className="about-section" data-testid="about-art-forms">
            <h2>Our Art Forms</h2>

            {artForms.map((artForm) => (
              <div className="art-form" key={artForm.id}>
                <h3>{artForm.title}</h3>
                <p>{artForm.description}</p>
              </div>
            ))}
          </section>
        )}

        {(process.title || process.text) && (
          <section className="about-section" data-testid="about-process">
            {process.title && <h2>{process.title}</h2>}
            {process.text && <p>{process.text}</p>}
          </section>
        )}

        {(commitment.title || commitment.text) && (
          <section className="about-section" data-testid="about-commitment">
            {commitment.title && <h2>{commitment.title}</h2>}
            {commitment.text && <p>{commitment.text}</p>}
          </section>
        )}
      </div>
    </div>
  );
};

export default About;
