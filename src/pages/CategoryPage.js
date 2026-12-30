import React, { useState, useEffect } from 'react';
import { useParams, Link } from 'react-router-dom';
import ArtCard from '../components/ArtCard';
import { useCurrency } from '../context/CurrencyContext';
import { artworksAPI, categoriesAPI } from '../services/api';
import '../styles/CategoryPage.css';

const CategoryPage = () => {
  const { categoryId } = useParams();
  const [category, setCategory] = useState(null);
  const [artworks, setArtworks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const { status, epoch, observe } = useCurrency();

  useEffect(() => {
    let superseded = false; // a later change of access location has its own load
    const loadData = async () => {
      try {
        const [categoryData, artworksData] = await Promise.all([
          categoriesAPI.getById(categoryId),
          artworksAPI.getAll()
        ]);
        if (superseded) return;
        if (!categoryData) {
          setNotFound(true);
        } else {
          setCategory(categoryData);
          setArtworks(artworksData.filter(art => art.category === categoryId));
        }
      } catch (error) {
        if (superseded) return;
        if (error.response?.status === 404) {
          setNotFound(true);
        } else {
          console.error('Failed to load category data:', error);
        }
      } finally {
        // A superseded load must not end the loading state: the page would read "Category Not Found" while the newer one runs.
        if (!superseded) setLoading(false);
      }
    };
    loadData();
    return () => { superseded = true; };
  }, [categoryId, epoch]);

  useEffect(() => { observe(artworks[0]); }, [artworks, status, observe]);

  if (loading) {
    return (
      <div className="category-page">
        <div className="container">
          <div className="loading">Loading...</div>
        </div>
      </div>
    );
  }

  if (notFound || !category) {
    return (
      <div className="category-page">
        <div className="container">
          <h1>Category Not Found</h1>
          <p>The category you're looking for doesn't exist.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="category-page">
      <div className="category-hero">
        <div className="category-hero-content">
          <h1>{category.name}</h1>
          <p>{category.description}</p>
        </div>
      </div>

      <div className="container">
        <Link to="/" className="back-to-home-link">← Back to Home</Link>
        <div className="category-content">
          <div className="category-header">
            <h2>Collection</h2>
            <p>{artworks.length} {artworks.length === 1 ? 'artwork' : 'artworks'} in this collection</p>
          </div>

          {artworks.length > 0 ? (
            <div className="artworks-grid">
              {artworks.map(artwork => (
                <ArtCard key={artwork.id} artwork={artwork} />
              ))}
            </div>
          ) : (
            <div className="no-artworks">
              <p>No artworks available in this category at the moment.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default CategoryPage;
