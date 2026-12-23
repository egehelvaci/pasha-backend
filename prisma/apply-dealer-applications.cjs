'use strict';

// The production database predates the current migration history. Never replay
// older migrations or seed business data as part of a release.
const { Client } = require('pg');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const name = '20261222090000_dealer_applications';
const sql = readFileSync(join(__dirname, 'migrations', name, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n');
const checksum = createHash('sha256').update(sql).digest('hex');
let stage = 'connect';

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('Missing DATABASE_URL');
  const db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000 });
  try {
    await db.connect();
    stage = 'lock';
    await db.query('BEGIN');
    await db.query("SET LOCAL search_path = public");
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query("SET LOCAL statement_timeout = '25s'");
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [name]);

    stage = 'history';
    const [state] = (await db.query(`
      SELECT to_regclass('_prisma_migrations') IS NOT NULL AS ledger,
             to_regclass('dealer_applications') IS NOT NULL AS present,
             to_regtype('"DealerApplicationStatus"') IS NOT NULL AS has_enum
    `)).rows;
    const history = state.ledger ? (await db.query(
      'SELECT finished_at, checksum FROM "_prisma_migrations" WHERE migration_name = $1 AND rolled_back_at IS NULL',
      [name]
    )).rows : [];
    if (state.present !== state.has_enum || (state.ledger && history.length !== Number(state.present)) ||
        history.some(row => !row.finished_at || row.checksum !== checksum)) {
      throw new Error('Inconsistent migration history');
    }
    if (!state.present) {
      if (!process.argv.includes('--apply')) {
        await db.query('ROLLBACK');
        console.log('DEALER_SCHEMA_PENDING');
        return;
      }
      stage = 'create';
      await db.query(sql);
      if (state.ledger) {
        stage = 'record';
        await db.query(`INSERT INTO "_prisma_migrations"
          (id, checksum, finished_at, migration_name, started_at, applied_steps_count)
          VALUES ($1, $2, NOW(), $3, NOW(), 1)`, [randomUUID(), checksum, name]);
      }
    }
    stage = 'verify_table';
    await db.query(`SELECT id, store_id, user_id, status, whatsapp_opt_in, whatsapp_phone,
      created_at, reviewed_at, reviewed_by FROM dealer_applications LIMIT 0`);
    stage = 'verify_password_reset_tokens';
    await db.query('SELECT user_id, is_used FROM password_reset_tokens LIMIT 0');
    stage = 'verify_settings';
    const [settings] = (await db.query(`
      SELECT EXISTS (SELECT 1 FROM "UserType" WHERE name = 'viewer') AS viewer,
             EXISTS (SELECT 1 FROM "PriceList" WHERE is_default AND is_active
                       AND (valid_from IS NULL OR valid_from <= NOW())
                       AND (valid_to IS NULL OR valid_to >= NOW())) AS prices
    `)).rows;
    stage = 'commit';
    await db.query('COMMIT');
    console.log('DEALER_SCHEMA_READY', state.present ? 'existing' : 'created',
      'viewer=' + settings.viewer, 'prices=' + settings.prices);
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

main().catch(error => {
  // Never expose the connection string or row data in deployment logs.
  console.error('DEALER_SCHEMA_FAILED', stage, error.code || 'check_failed');
  process.exitCode = 1;
});
