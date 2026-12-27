/**
 * Seed demo accounts so anyone can immediately test auth, orders, dispatch & ops.
 * Safe to run multiple times (skips accounts that already exist).
 *
 * Usage: npm run seed
 */
import { initDb, closeDb, query } from '../src/db/index.js';
import { registerUser } from '../src/services/authService.js';
import { seedRiderLocation } from '../src/services/locationService.js';

const DEMO_USERS = [
  { email: 'admin@tomato.dev', password: 'password123', name: 'Ops Admin', role: 'admin' },
  { email: 'customer@tomato.dev', password: 'password123', name: 'Aarav Sharma', role: 'customer' },
  { email: 'restaurant@tomato.dev', password: 'password123', name: 'Spice Garden Indore', role: 'restaurant', lat: 22.7196, lng: 75.8577 },
  { email: 'rider1@tomato.dev', password: 'password123', name: 'Ravi Rider 1', role: 'rider', capacity: 2 },
  { email: 'rider2@tomato.dev', password: 'password123', name: 'Vikram Rider 2', role: 'rider', capacity: 2 },
];

async function main() {
  await initDb();
  console.log('Seeding Tomato Live demo accounts...');

  for (const user of DEMO_USERS) {
    const existing = await query('SELECT id, role FROM users WHERE email = $1', [user.email]);
    if (existing.rowCount > 0) {
      console.log(`  • Already exists: ${user.email} (${user.role})`);
      continue;
    }

    const { user: created } = await registerUser(user);
    if (user.role === 'rider') {
      const offset = user.email.includes('rider1') ? 0.002 : 0.005;
      await seedRiderLocation(created.id, 22.7196 + offset, 75.8577 + offset);
    }
    console.log(`  ✓ Created: ${user.email} / ${user.password} (${user.role}) id=${created.id}`);
  }

  await closeDb();
  console.log('Done.');
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
