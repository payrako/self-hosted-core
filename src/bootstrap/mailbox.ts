import { pool } from "../platform/postgres";
import { open } from "../platform/private-values";
async function latest() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email || process.env.PAYRAKO_ENV !== "sandbox" || process.env.SMTP_HOST)
    throw Error("local_mailbox_only");
  const {
    rows: [row],
  } = await pool.query(
    "SELECT purpose,message FROM access_mail WHERE email=$1 AND purpose IN ('register','reset') AND due='infinity'::timestamptz AND expires_at>now() ORDER BY expires_at DESC LIMIT 1",
    [email],
  );
  if (!row) throw Error("no_active_code");
  process.stdout.write(
    open(row.message, "mail:" + email + ":" + row.purpose) + "\n",
  );
}
latest()
  .catch(() => {
    console.error("No active code in the local sandbox mailbox.");
    process.exitCode = 1;
  })
  .finally(() => pool.end());
