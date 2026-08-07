'use strict';

const client = String(process.env.DB_CLIENT || 'mysql').trim().toLowerCase();

if (client === 'mysql') {
  module.exports = require('./db-mysql');
} else if (client === 'sqlite' || client === 'sqlite3') {
  module.exports = require('./db-sqlite');
} else {
  throw new Error(`Unsupported DB_CLIENT: ${client}`);
}
