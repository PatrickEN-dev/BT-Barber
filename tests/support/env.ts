/** Matches docker-compose.test.yml and the CI service. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5433/bt_barber_test";

/** The tests wipe every table, so refuse anything that isn't clearly a test database. */
export const assertTestDatabase = (url: string) => {
  const name = new URL(url).pathname.slice(1);
  if (!name.endsWith("_test")) {
    throw new Error(`Refusing to run: database "${name}" doesn't end with "_test".`);
  }
};
