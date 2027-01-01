// Exits 1 unless DATABASE_URL passes the check. For the shell script.
import { requireLocalDatabase } from './local-database.mjs';

try {
  requireLocalDatabase(process.env.DATABASE_URL);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
