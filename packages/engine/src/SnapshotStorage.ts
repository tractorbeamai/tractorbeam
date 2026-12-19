/** Storage adapters for the single-writer snapshot interpreter. @stability unstable */
export { Database, DatabaseError, table, Transaction } from "./internal/database.ts";
export { withStorage } from "./internal/snapshotEngine.ts";
export { make, type Version } from "./internal/snapshots.ts";
