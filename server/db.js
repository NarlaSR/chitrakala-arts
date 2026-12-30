const { Pool, types } = require('pg');

// DATE columns (shipment expected/shipped/delivered dates) carry no time and no timezone. node-postgres would turn them
// into a Date at local midnight, which the browser then shows a day early for viewers west of the server's zone.
// Return the plain "YYYY-MM-DD" text instead (type OID 1082).
types.setTypeParser(1082, (value) => value);

// Create PostgreSQL connection pool
const isProduction = process.env.NODE_ENV === 'production';
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ...(isProduction ? { ssl: { rejectUnauthorized: false } } : {}),
  // A database that accepts a connection and never answers would otherwise hold every place in the pool for good. The
  // limit is under the nine seconds after which the website gives up on a request.
  connectionTimeoutMillis: 8000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000
});

// A connection that is lost, by a database restart or a network break, must not stop the server. node-postgres reports it
// as an 'error' event: on the pool for an idle connection, and on the connection itself for one that is checked out and
// between two queries. An event nobody listens to ends the process. The pool drops the broken connection and opens a new
// one when next asked; a transaction that was open on it is rolled back by the database. The connection reports the loss;
// the pool repeats it for an idle one, and only needs someone listening.
pool.on('connect', (client) => client.on('error', (error) => console.error('Database connection lost:', error.code || error.message)));
pool.on('error', () => {});

// Check if database is configured
const isDatabaseConfigured = () => {
  return !!process.env.DATABASE_URL;
};

// Initialize database schema
async function initializeDatabase() {
  if (!isDatabaseConfigured()) {
    console.log('⚠️  DATABASE_URL not configured - skipping database initialization');
    console.log('⚠️  Server will use JSON files for data storage');
    return;
  }

  const client = await pool.connect();
  
  try {
    // Start transaction
    await client.query('BEGIN');

    // Create users table
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(50) PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        role VARCHAR(20) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create artworks table
    await client.query(`
      CREATE TABLE IF NOT EXISTS artworks (
        id VARCHAR(50) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        category VARCHAR(50) NOT NULL,
        price DECIMAL(10, 2),
        description TEXT,
        dimensions VARCHAR(100),
        materials VARCHAR(255),
        image VARCHAR(255),
        featured BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        price_inr NUMERIC(10,2),
        price_usd NUMERIC(10,2),
        fx_rate_used NUMERIC(10,4),
        multiplier_used NUMERIC(10,4)
      )
    `);

    // Create about table (single row)
    await client.query(`
      CREATE TABLE IF NOT EXISTS about (
        id INTEGER PRIMARY KEY DEFAULT 1,
        story_title VARCHAR(255),
        story_paragraphs TEXT[],
        story_image VARCHAR(255),
        process_title VARCHAR(255),
        process_text TEXT,
        commitment_title VARCHAR(255),
        commitment_text TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);

    // Create art_forms table
    await client.query(`
      CREATE TABLE IF NOT EXISTS art_forms (
        id VARCHAR(50) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        display_order INTEGER DEFAULT 0
      )
    `);

    // Create contact table (single row)
    await client.query(`
      CREATE TABLE IF NOT EXISTS contact (
        id INTEGER PRIMARY KEY DEFAULT 1,
        emails TEXT[],
        phone VARCHAR(50),
        address_street VARCHAR(255),
        address_city VARCHAR(100),
        address_state VARCHAR(50),
        address_zip VARCHAR(20),
        hours_weekdays VARCHAR(100),
        hours_weekend VARCHAR(100),
        social_facebook VARCHAR(255),
        social_instagram VARCHAR(255),
        social_pinterest VARCHAR(255),
        social_twitter VARCHAR(255),
        show_hours BOOLEAN DEFAULT TRUE,
        show_address BOOLEAN DEFAULT TRUE,
        show_social BOOLEAN DEFAULT FALSE,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);

    // Create settings table (single row)
    await client.query(`
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        site_name VARCHAR(255),
        tagline VARCHAR(255),
        copyright TEXT,
        social_facebook VARCHAR(255),
        social_instagram VARCHAR(255),
        social_pinterest VARCHAR(255),
        social_twitter VARCHAR(255),
        social_youtube VARCHAR(255),
        developer_name VARCHAR(255),
        developer_logo VARCHAR(255),
        developer_website VARCHAR(255),
        developer_show_credit BOOLEAN DEFAULT TRUE,
        show_social BOOLEAN DEFAULT TRUE,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);

    // Create pricing_settings table for currency configuration
    await client.query(`
      CREATE TABLE IF NOT EXISTS pricing_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Insert default pricing settings if they don't exist
    await client.query(`
      INSERT INTO pricing_settings (key, value)
      VALUES
        ('fx_rate', '83'),
        ('usd_multiplier', '1.75')
      ON CONFLICT (key) DO NOTHING
    `);

    // Create app_settings table for general admin-controlled toggles
    // (e.g. maintenance mode) - separate from pricing_settings since these
    // control site behavior, not currency/pricing math.
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_by VARCHAR(100)
      )
    `);

    // Insert default maintenance mode (off) if not already set. Safe to
    // re-run: does nothing if an admin has already set a value.
    await client.query(`
      INSERT INTO app_settings (key, value)
      VALUES ('maintenance_mode', 'false')
      ON CONFLICT (key) DO NOTHING
    `);

    // Add image blob columns if they don't exist
    await client.query(`
      ALTER TABLE artworks 
      ADD COLUMN IF NOT EXISTS image_data BYTEA,
      ADD COLUMN IF NOT EXISTS image_mime_type VARCHAR(50),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ADD COLUMN IF NOT EXISTS price_inr NUMERIC(10,2),
      ADD COLUMN IF NOT EXISTS price_usd NUMERIC(10,2),
      ADD COLUMN IF NOT EXISTS fx_rate_used NUMERIC(10,4),
      ADD COLUMN IF NOT EXISTS multiplier_used NUMERIC(10,4)
    `);

    await client.query(`
      ALTER TABLE about 
      ADD COLUMN IF NOT EXISTS story_image_data BYTEA,
      ADD COLUMN IF NOT EXISTS story_image_mime_type VARCHAR(50)
    `);

    await client.query(`
      ALTER TABLE settings 
      ADD COLUMN IF NOT EXISTS logo_data BYTEA,
      ADD COLUMN IF NOT EXISTS logo_mime_type VARCHAR(50)
    `);

    // Create categories table
    await client.query(`
      CREATE TABLE IF NOT EXISTS categories (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        display_order INTEGER DEFAULT 0,
        image VARCHAR(255)
      )
    `);

    // Seed existing categories (preserves existing artwork category foreign values)
    await client.query(`
      INSERT INTO categories (id, name, description, display_order, image) VALUES
        ('dot-mandala', 'Dot Mandala Art', 'Intricate dot patterns creating beautiful mandala designs, combining precision and creativity.', 1, '/assets/images/categories/dot-mandala.png'),
        ('lippan-art', 'Lippan Art', 'Traditional mirror and clay work art from Gujarat, featuring stunning geometric patterns.', 2, '/assets/images/categories/lippan-art.png'),
        ('textile-design', 'Textile Art', 'Hand-painted and designed textile pieces that blend tradition with contemporary aesthetics.', 3, '/assets/images/categories/textile-design.png')
      ON CONFLICT (id) DO UPDATE SET
        image = EXCLUDED.image
      WHERE categories.image IS NULL OR categories.image = ''
    `);

    await client.query('COMMIT');
    console.log('✅ Database schema initialized successfully');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Error initializing database schema:', error);
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  pool,
  initializeDatabase,
  isDatabaseConfigured
};
