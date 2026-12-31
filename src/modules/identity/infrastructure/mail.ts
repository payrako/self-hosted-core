import { createTransport } from "nodemailer";
import { pool, type DB } from "../../../platform/postgres";
import { open, seal } from "../../../platform/private-values";

export async function queueMail(
  db: DB,
  email: string,
  purpose: string,
  body: string,
  minutes: number,
) {
  // A local message has no delivery date, even after a later switch to SMTP.
  await db.query(
    `INSERT INTO access_mail(email,purpose,message,expires_at,due)
 VALUES($1,$2,$3,now()+$4*interval '1 minute',CASE WHEN $5 THEN now() ELSE 'infinity'::timestamptz END)
 ON CONFLICT(email,purpose) DO UPDATE SET id=excluded.id,message=excluded.message,expires_at=excluded.expires_at,tries=0,due=excluded.due`,
    [
      email,
      purpose,
      seal(body, "mail:" + email + ":" + purpose),
      minutes,
      Boolean(process.env.SMTP_HOST),
    ],
  );
}
export async function cleanAccess() {
  await pool.query(`DELETE FROM sessions WHERE expires_at<now();
 UPDATE sessions SET pending_factor=null,pending_until=null WHERE pending_until<now();
 DELETE FROM identity_limits WHERE until_at<now();
 DELETE FROM challenges WHERE expires_at<now();
 DELETE FROM invitations WHERE expires_at<now();
 DELETE FROM access_mail WHERE expires_at<now();
 DELETE FROM access_history WHERE happened_at<now()-interval '365 days'`);
}
export function mailWorker() {
  const {
    SMTP_HOST: host,
    SMTP_FROM: from,
    SMTP_USER: user,
    SMTP_PASSWORD: pass,
  } = process.env;
  if (!host) return;
  if (!from || !user || !pass) throw Error("missing_mail_configuration");
  const smtp = createTransport({
    host,
    port: 465,
    secure: true,
    auth: { user, pass },
    connectionTimeout: 8000,
    socketTimeout: 12000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return delivery((message) => smtp.sendMail({ from, ...message }));
}
type Message = { to: string; subject: string; text: string };
export function delivery(send: (message: Message) => Promise<unknown>) {
  return async function deliverMail() {
    const {
      rows: [mail],
    } =
      await pool.query(`UPDATE access_mail SET tries=tries+1,due=now()+interval '1 minute'*(tries+1)
  WHERE id=(SELECT id FROM access_mail WHERE due<=now() AND expires_at>now() AND tries<5 ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING id,email,purpose,message`);
    if (!mail) return false;
    const message = open(
      mail.message,
      "mail:" + mail.email + ":" + mail.purpose,
    );
    await send({ to: mail.email, ...accessMessage(mail.purpose, message) });
    await pool.query("DELETE FROM access_mail WHERE id=$1", [mail.id]);
    return true;
  };
}

// Access mail is queued before a recipient language is known. Keep a single
// code in the body so copying it is unambiguous in either language.
function accessMessage(purpose: string, code: string): Omit<Message, "to"> {
  if (purpose.startsWith("invite:")) {
    return {
      subject: "Payrako · Invitation",
      text: [
        "Vous avez reçu une invitation à rejoindre une organisation sur Payrako. Connectez-vous avec cette adresse e-mail et ouvrez vos invitations dans les 7 jours.",
        "You’ve been invited to join an organization on Payrako. Sign in with this email address and open your invitations within 7 days.",
      ].join("\n\n"),
    };
  }
  const reset = purpose === "reset";
  return {
    subject: reset
      ? "Payrako · Réinitialisation / Password reset"
      : "Payrako · Code de vérification / Verification code",
    text: [
      reset
        ? "Utilisez ce code pour réinitialiser votre mot de passe."
        : "Utilisez ce code pour confirmer votre adresse e-mail.",
      reset
        ? "Use this code to reset your password."
        : "Use this code to verify your email address.",
      code,
      "Ce code est valable 15 minutes à partir de la demande. Ne le partagez avec personne. Si vous n’avez rien demandé, ignorez ce message.",
      "This code is valid for 15 minutes from the time of your request. Don’t share it with anyone. If you didn’t request it, ignore this message.",
    ].join("\n\n"),
  };
}
