// Test-only: an in-memory D1 look-alike (src/node/d1.js) with every channel migration applied.
import { SqliteD1 } from '../src/node/d1.js';

const clean = (args) => args.map((a) => (a === undefined ? null : a));

export class D1Shim extends SqliteD1 {
  constructor() {
    super(':memory:');
    this.migrate();
  }
  q(sql, ...args) { return this.db.prepare(sql).all(...clean(args)); }
}
