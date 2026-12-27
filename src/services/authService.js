import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { query, withTransaction } from '../db/index.js';
import { Errors } from '../utils/errors.js';
import { signToken } from '../middleware/auth.js';

const BCRYPT_ROUNDS = 10;

export async function registerUser({ email, password, name, role, capacity = 2, lat = 22.7196, lng = 75.8577 }) {
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await query('SELECT id FROM users WHERE email = $1', [normalizedEmail]);
  if (existing.rowCount > 0) {
    throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const id = crypto.randomUUID();

  const user = await withTransaction(async (client) => {
    const res = await client.query(
      `INSERT INTO users (id, email, password_hash, name, role)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, name, role, created_at`,
      [id, normalizedEmail, passwordHash, name.trim(), role]
    );

    if (role === 'restaurant') {
      await client.query(
        `INSERT INTO restaurants (id, name, lat, lng)
         VALUES ($1, $2, $3, $4)`,
        [id, name.trim(), lat, lng]
      );
    } else if (role === 'rider') {
      await client.query(
        `INSERT INTO riders (id, capacity, active_order_count, is_online)
         VALUES ($1, $2, 0, FALSE)`,
        [id, capacity]
      );
    }

    return res.rows[0];
  });

  return {
    user,
    token: signToken(user),
  };
}

export async function loginUser({ email, password }) {
  const normalizedEmail = email.trim().toLowerCase();
  const res = await query(
    `SELECT id, email, password_hash, name, role, created_at
     FROM users
     WHERE email = $1`,
    [normalizedEmail]
  );

  if (res.rowCount === 0) {
    throw Errors.unauthorized('Invalid email or password');
  }

  const row = res.rows[0];
  const valid = await bcrypt.compare(password, row.password_hash);
  if (!valid) {
    throw Errors.unauthorized('Invalid email or password');
  }

  const user = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    created_at: row.created_at,
  };

  return {
    user,
    token: signToken(user),
  };
}

export async function getUserProfile(userId) {
  const res = await query(
    `SELECT u.id, u.email, u.name, u.role, u.created_at,
            r.capacity, r.active_order_count, r.is_online, r.last_seen_at,
            rest.lat AS restaurant_lat, rest.lng AS restaurant_lng, rest.avg_prep_minutes
     FROM users u
     LEFT JOIN riders r ON r.id = u.id
     LEFT JOIN restaurants rest ON rest.id = u.id
     WHERE u.id = $1`,
    [userId]
  );

  if (res.rowCount === 0) {
    throw Errors.notFound('User not found');
  }

  const row = res.rows[0];
  const profile = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    created_at: row.created_at,
  };

  if (row.role === 'rider') {
    profile.rider = {
      capacity: row.capacity,
      active_order_count: row.active_order_count,
      is_online: row.is_online,
      last_seen_at: row.last_seen_at,
    };
  } else if (row.role === 'restaurant') {
    profile.restaurant = {
      lat: row.restaurant_lat,
      lng: row.restaurant_lng,
      avg_prep_minutes: row.avg_prep_minutes,
    };
  }

  return profile;
}
