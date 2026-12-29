// Loading the JS wrapper can succeed even when the native addon cannot open.
export async function hasSqlite() {
  try {
    const { default: Database } = await import('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}
