import type { Rules, Purpose } from "./channel";

export type Content = { subject: string; text: string };
export type Context = {
  purpose: Purpose;
  locale: Rules["locale"];
  caseId: string | null;
  action: string | null;
  severity: string | null;
  kind: string | null;
};
const actions: Record<string, [string, string]> = {
  opened: ["Nouvel écart", "New discrepancy"],
  changed: ["Écart modifié", "Discrepancy changed"],
  reminder: ["Rappel", "Reminder"],
  escalated: ["Délai dépassé", "Overdue"],
  reopen: ["Dossier rouvert", "Case reopened"],
  reopened: ["Écart réapparu", "Recurring discrepancy"],
  accept: ["Écart accepté", "Discrepancy accepted"],
  resolved: ["Dossier résolu", "Case resolved"],
};
const kinds: Record<string, [string, string]> = {
  credit: ["crédit bancaire", "bank credit"],
  refund: ["remboursement", "refund"],
  payout: ["versement PSP", "PSP payout"],
  payment: ["paiement", "payment"],
  source: ["source", "statement source"],
  receipt: ["notification PSP", "Provider notification"],
  delivery: ["webhook", "webhook"],
};
// Send no merchant-controlled text, account names, notes, amounts or links.
export function content(input: Context, code?: string): Content {
  const fr = input.locale === "fr",
    index = fr ? 0 : 1;
  if (input.purpose === "verification") {
    if (!code || !/^\d{6}$/.test(code)) throw Error("notice_expired");
    return {
      subject: fr
        ? "Payrako · Code d’activation des alertes"
        : "Payrako · Alert activation code",
      text: fr
        ? "Payrako - Code d'activation des alertes " +
          code +
          ". Valable 10 min. Ne le partagez pas. Si vous n'avez rien demandé, ignorez ce message."
        : "Payrako - Alert activation code " +
          code +
          ". Valid for 10 min. Do not share it. If you did not request it, ignore this message.",
    };
  }
  const subject = fr ? "Payrako · Rapprochement" : "Payrako · Reconciliation";
  if (input.purpose === "test")
    return {
      subject,
      text: fr
        ? "Payrako - Test des alertes de rapprochement. Aucune action requise."
        : "Payrako - Reconciliation alert test. No action required.",
    };
  const name = actions[input.action ?? ""]?.[index],
    kind = kinds[input.kind ?? ""]?.[index];
  if (!name || !kind || !input.caseId) throw Error("notice_invalid");
  const priority =
    input.severity === "critical"
      ? fr
        ? "Critique"
        : "Critical"
      : fr
        ? "À vérifier"
        : "Review";
  return {
    subject: subject + " / " + priority,
    text:
      "Payrako - " +
      priority +
      " - " +
      name +
      " (" +
      kind +
      ") - " +
      input.caseId +
      " - " +
      (fr ? "Ouvrez Rapprochement." : "Open Reconciliation."),
  };
}
