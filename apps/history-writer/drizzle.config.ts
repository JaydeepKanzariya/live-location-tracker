import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env['DATABASE_URL'] ?? 'postgres://tracker:tracker@localhost:5432/tracker',
  },
  // Ignore PostGIS internal catalog tables/views (spatial_ref_sys, geography_columns, etc.)
  extensionsFilters: ['postgis'],
});
