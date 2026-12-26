/**
 * Runs once, before the server handles the first request.
 *
 * Most pages format dates on the server, and "today" in the dashboards is the
 * server's day. Hosts run in UTC, which showed a 15:00 booking as 18:00 to the
 * shop. Every shop is in Brazil, so the server uses the time of São Paulo.
 *
 * It is set here because Vercel doesn't allow a TZ environment variable.
 */
export function register() {
  process.env.TZ = "America/Sao_Paulo";
}
