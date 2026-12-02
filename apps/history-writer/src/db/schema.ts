import {
  bigint,
  customType,
  index,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * PostGIS geography(Point, 4326) custom column type for Drizzle ORM.
 * Bulk writes construct points via ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography.
 */
export const geographyPoint = customType<{
  data: { lat: number; lng: number };
  driverData: string;
}>({
  dataType() {
    return 'geography(Point, 4326)';
  },
  toDriver(value) {
    return `SRID=4326;POINT(${value.lng} ${value.lat})`;
  },
});

export const users = pgTable('users', {
  id: text('id').primaryKey(), // OIDC sub
  issuer: text('issuer').notNull(),
  displayName: text('display_name').notNull(),
  email: text('email'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }).notNull().defaultNow(),
  erasedAt: timestamp('erased_at', { withTimezone: true }),
});

export const locationHistory = pgTable(
  'location_history',
  {
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(), // gateway receivedAt
    userId: text('user_id').notNull(),
    eventId: uuid('event_id').notNull(),
    geom: geographyPoint('geom').notNull(),
    accuracyM: real('accuracy_m'),
    speedMps: real('speed_mps'),
    headingDeg: real('heading_deg'),
    source: text('source').notNull(),
    kafkaPartition: smallint('kafka_partition').notNull(),
    kafkaOffset: bigint('kafka_offset', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    // Unique constraints on TimescaleDB hypertables MUST include the partitioning time column.
    primaryKey({
      name: 'location_history_pkey',
      columns: [table.userId, table.recordedAt, table.eventId],
    }),
    index('location_history_user_recorded_idx').on(table.userId, table.recordedAt.desc()),
  ],
);

export const userLastLocation = pgTable('user_last_location', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id),
  geom: geographyPoint('geom').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
